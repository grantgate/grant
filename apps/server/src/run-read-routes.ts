// SPDX-License-Identifier: Apache-2.0
// Reading runs with the session (.plan/09 §13.4), for anyone in the organization, as releases are: a
// project's runs, or those of every project that wait for approval, a page at a time and newest first, and
// one run by its id or by its number in a project.

import { RUN_STATUSES, type RunStatus } from '@grantgate/config-model'
import type { ConfigStore, RunListQuery, RunReadStore, RunRef } from '@grantgate/db'
import { type Context, Hono } from 'hono'
import { type OrgAuth, orgAccess } from './org-access.ts'
import { cursorTime, cursorUuid, readPage, writeCursor } from './paging.ts'
import { problem } from './problem.ts'
import {
    accountOf,
    admittedConfigs,
    type RunViewPorts,
    runDetail,
    runEventView,
    runView
} from './run-view.ts'
import { UNSTORABLE } from './unstorable.ts'

export interface RunReadOptions {
    auth: OrgAuth
    store: Pick<RunReadStore, 'listRuns' | 'viewRun' | 'readRunEvents' | 'listUserNames'> &
        Pick<ConfigStore, 'findProject' | 'getRevision'>
    log: RunViewPorts['log']
}

/** Events a run's page shows: the latest; it says when there are more. */
export const RUN_EVENTS_SHOWN = 50

/** Longest id a filter takes. */
const MAX_ID = 200

type FilterError = { pointer: string; code: string; message: string }

/** What the dashboard calls each filter, so the person reads which one to change. */
const FILTER_NAMES: Record<string, string> = {
    '/projectId': 'Project',
    '/status': 'Status',
    '/actionId': 'Action',
    '/environmentId': 'Environment',
    '/limit': 'limit',
    '/cursor': 'cursor'
}

const WAITING = 'awaiting_approval'

/** `?projectId=`, `?status=failed,timed_out`, `?actionId=` and `?environmentId=`, and what is wrong. */
function readFilter(c: Context) {
    const projectId = c.req.query('projectId')
    const status = c.req.query('status')
    const actionId = c.req.query('actionId')
    const environmentId = c.req.query('environmentId')
    const statuses = status === undefined ? undefined : (status.split(',') as RunStatus[])
    const errors: FilterError[] = []
    const refuse = (pointer: string, message: string) => errors.push({ pointer, code: 'invalid', message })

    if (statuses?.some((value) => !RUN_STATUSES.includes(value)))
        refuse('/status', `One or more of ${RUN_STATUSES.join(', ')}, separated by commas.`)
    for (const [pointer, value] of [
        ['/projectId', projectId],
        ['/actionId', actionId],
        ['/environmentId', environmentId]
    ] as const) {
        if (value !== undefined && (!value || value.length > MAX_ID || UNSTORABLE.test(value)))
            refuse(pointer, `An id of 1 to ${MAX_ID} characters.`)
    }
    if (projectId === undefined) {
        // The one list across projects there is an index for (.plan/10).
        if (!statuses?.every((value) => value === WAITING))
            refuse('/projectId', `Required, except to list every project's runs with status=${WAITING}.`)
        if (actionId !== undefined) refuse('/actionId', 'Needs projectId: an action belongs to a project.')
        if (environmentId !== undefined)
            refuse('/environmentId', 'Needs projectId: an environment belongs to a project.')
    }

    return { errors, projectId, statuses, actionId, environmentId }
}

const notFound = (c: Context, detail: string) =>
    problem(c, { status: 404, code: 'not_found', title: 'Not found', detail })

/** One answer for every run the person may not know of. */
const noRun = (c: Context) => notFound(c, 'There is no such run in this organization.')

export function runReadRoutes({ auth, store, log }: RunReadOptions): Hono {
    const app = new Hono()

    const namesOf = async (actors: readonly string[]) => {
        const accounts = actors.map(accountOf).filter((id) => id !== undefined)
        return new Map((await store.listUserNames(accounts)).map(({ id, name }) => [id, name]))
    }

    async function answerRun(c: Context, orgId: string, ref: RunRef) {
        const run = await store.viewRun({ orgId }, ref)
        if (!run) return noRun(c)
        // One more than shown, to know whether older ones are left out.
        const events = await store.readRunEvents({ orgId }, run.id, { last: RUN_EVENTS_SHOWN + 1 })
        const shown = events.slice(-RUN_EVENTS_SHOWN)
        const names = await namesOf([run.actorId, ...shown.map(({ actor }) => actor)])
        const config = await admittedConfigs({ store, log }, orgId)(run)

        return c.json({
            run: runDetail(run, config, names),
            events: shown.map((event) => runEventView(event, names)),
            olderEvents: events.length > RUN_EVENTS_SHOWN
        })
    }

    app.get('/runs/:runId', async (c) => {
        const allowed = await orgAccess(c, auth)
        if (!allowed.ok) return allowed.response

        return answerRun(c, allowed.access.orgId, { id: c.req.param('runId') })
    })

    app.get('/projects/:project/runs/:number', async (c) => {
        const allowed = await orgAccess(c, auth)
        if (!allowed.ok) return allowed.response

        const orgId = allowed.access.orgId
        const number = c.req.param('number')
        const project = await store.findProject(orgId, c.req.param('project'))
        if (!project || !/^[1-9]\d{0,9}$/.test(number)) return noRun(c)

        return answerRun(c, orgId, { projectId: project.id, number: Number(number) })
    })

    app.get('/runs', async (c) => {
        const allowed = await orgAccess(c, auth)
        if (!allowed.ok) return allowed.response

        const filter = readFilter(c)
        const page = readPage(c, ([createdAt, id]) => {
            const at = cursorTime(createdAt)
            const after = cursorUuid(id)
            return at && after ? { createdAt: at, id: after } : null
        })
        // Everything wrong with the request at once, so it is fixed in one go.
        if (!page.ok || filter.errors.length) {
            const errors = [...(page.ok ? [] : page.errors), ...filter.errors]
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                title: 'Invalid filter',
                detail: `Change ${errors
                    .map(({ pointer, message }) => `${FILTER_NAMES[pointer]} (${message.replace(/\.$/, '')})`)
                    .join(' and ')}, then list again.`,
                errors
            })
        }

        const orgId = allowed.access.orgId
        const { projectId, statuses, actionId, environmentId } = filter
        const paged = { limit: page.limit + 1, ...(page.after && { after: page.after }) }
        let query: RunListQuery = { ...paged, statuses: [WAITING] as const }
        if (projectId !== undefined) {
            const project = await store.findProject(orgId, projectId)
            if (!project) return notFound(c, `There is no project ${projectId} in this organization.`)
            query = {
                ...paged,
                projectId: project.id,
                ...(statuses && { statuses }),
                ...(actionId !== undefined && { actionId }),
                ...(environmentId !== undefined && { environmentId })
            }
        }

        const rows = await store.listRuns({ orgId }, query)
        const items = rows.slice(0, page.limit)
        const last = items.at(-1)
        const names = await namesOf(items.map(({ actorId }) => actorId))
        const configOf = admittedConfigs({ store, log }, orgId)
        const views = []
        for (const run of items) views.push(runView(run, await configOf(run), names))

        return c.json({
            items: views,
            nextCursor:
                rows.length > page.limit && last ? writeCursor([last.createdAt.toISOString(), last.id]) : null
        })
    })

    return app
}
