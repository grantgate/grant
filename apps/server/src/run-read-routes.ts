// SPDX-License-Identifier: Apache-2.0
// Reading runs with the session (.plan/09 §13.4), for anyone in the organization, as releases are: a
// project's runs, or those of every project that wait for approval, a page at a time and newest first, one
// run by its id or by its number in a project, and what a project's runs can be filtered by.

import { RUN_SOURCES, RUN_STATUSES, type RunSource, type RunStatus, rfc3339 } from '@grantgate/config-model'
import type { ConfigStore, RunListQuery, RunReadStore, RunRef, ViewedRun } from '@grantgate/db'
import { said, type Words } from '@grantgate/words'
import { type Context, Hono } from 'hono'
import type { z } from 'zod'
import { describe } from './api-docs.ts'
import { type OrgAccess, type OrgAuth, orgAccess } from './org-access.ts'
import {
    cursorTime,
    cursorUuid,
    filterReason,
    filterRefusal,
    MAX_LIMIT,
    readPage,
    writeCursor
} from './paging.ts'
import { problem } from './problem.ts'
import type { RunDecisionReads } from './run-decision.ts'
import {
    ATTEMPTS,
    type DecisionPorts,
    KEPT_CHANGING,
    NOT_JUDGED,
    openApproval,
    openWork
} from './run-mine.ts'
import * as api from './run-read-routes.docs.ts'
import {
    accountOf,
    actorOf,
    admittedConfigs,
    approvalView,
    approversView,
    checklistOf,
    checklistView,
    personView,
    type RunViewPorts,
    runDetail,
    runEventView,
    runView
} from './run-view.ts'
import type { RunWorkReads } from './run-work.ts'
import { UNSTORABLE } from './unstorable.ts'

export interface RunReadOptions {
    auth: OrgAuth
    store: Pick<
        RunReadStore,
        'listRuns' | 'listRequesters' | 'viewRun' | 'readRunEvents' | 'listRunDecisions' | 'listUserNames'
    > &
        Pick<ConfigStore, 'findProject'> &
        RunDecisionReads &
        RunWorkReads
    clock: DecisionPorts['clock']
    ids: DecisionPorts['ids']
    log: RunViewPorts['log']
}

/** Events a run's page shows: the latest; it says when there are more. */
export const RUN_EVENTS_SHOWN = 50

/** How many of a project's newest runs are looked at for who asked, and how many of those are given. */
export const RUNS_READ_FOR_REQUESTERS = 1_000
export const REQUESTERS_SHOWN = 50

/** Longest id a filter takes. */
const MAX_ID = 200

type FilterError = { pointer: string; code: string; message: string; words?: Words }

/** What the dashboard calls each filter, so the person reads which one to change. */
const FILTER_NAMES: Record<string, string> = {
    '/source': 'Source',
    '/requester': 'Requester',
    '/since': 'Since',
    '/until': 'Until',
    '/projectId': 'Project',
    '/status': 'Status',
    '/actionId': 'Action',
    '/environmentId': 'Place',
    '/releaseId': 'Release',
    '/limit': 'limit',
    '/cursor': 'cursor'
}

const WAITING = 'awaiting_approval'

/** The filters of the list, each taken once. `limit` and `cursor` are the page's, read as on every list. */
const FILTERS = [
    'projectId',
    'status',
    'actionId',
    'environmentId',
    'releaseId',
    'source',
    'requester',
    'since',
    'until'
]

/** An ISO 8601 time with its zone, of a year both databases compare; null for anything else. */
const readTime = (value: string) =>
    rfc3339.safeParse(value).success ? cursorTime(new Date(value).toISOString()) : null

/**
 * `?projectId=`, `?status=failed,timed_out`, `?actionId=`, `?environmentId=`, `?releaseId=`,
 * `?source=web,api`, `?requester=`, `?since=` and `?until=`, and what is wrong with them.
 */
function readFilter(c: Context) {
    const projectId = c.req.query('projectId')
    const status = c.req.query('status')
    const actionId = c.req.query('actionId')
    const environmentId = c.req.query('environmentId')
    const releaseId = c.req.query('releaseId')
    const source = c.req.query('source')
    const requester = c.req.query('requester')
    const statuses = status === undefined ? undefined : (status.split(',') as RunStatus[])
    const sources = source === undefined ? undefined : (source.split(',') as RunSource[])
    const errors: FilterError[] = []
    const refuse = (pointer: string, { message, words }: { message: string; words: Words }) =>
        errors.push({ pointer, code: 'invalid', message, words })
    const needsProject = (kind: 'action' | 'environment' | 'release' | 'list', message: string) =>
        filterReason(message, (detail) => said('run.filter.needs_project', { params: { kind }, detail }))

    // Each is read by its name below, which takes the first and drops the rest without a word.
    for (const name of FILTERS) {
        if ((c.req.queries(name)?.length ?? 0) < 2) continue
        const list = name === 'status' || name === 'source'
        const how = list ? ', its values separated by commas' : ''
        const message = `Given more than once: send it once${how}.`
        refuse(
            `/${name}`,
            filterReason(message, (detail) =>
                said('run.filter.repeated', { params: { list: list ? 'yes' : 'no' }, detail })
            )
        )
    }
    if (statuses?.some((value) => !RUN_STATUSES.includes(value)))
        refuse(
            '/status',
            filterReason(`One or more of ${RUN_STATUSES.join(', ')}, separated by commas.`, (detail) =>
                said('run.filter.status', { params: { statuses: [...RUN_STATUSES] }, detail })
            )
        )
    if (sources?.some((value) => !RUN_SOURCES.includes(value)))
        refuse(
            '/source',
            filterReason(`One or more of ${RUN_SOURCES.join(', ')}, separated by commas.`, (detail) =>
                said('run.filter.source', { params: { sources: [...RUN_SOURCES] }, detail })
            )
        )
    for (const [pointer, value] of [
        ['/projectId', projectId],
        ['/actionId', actionId],
        ['/environmentId', environmentId],
        ['/releaseId', releaseId],
        ['/requester', requester]
    ] as const) {
        if (value !== undefined && (!value || value.length > MAX_ID || UNSTORABLE.test(value)))
            refuse(
                pointer,
                filterReason(`An id of 1 to ${MAX_ID} characters.`, (detail) =>
                    said('run.filter.id', { params: { max: MAX_ID }, detail })
                )
            )
    }
    const time = (name: 'since' | 'until') => {
        const value = c.req.query(name)
        if (value === undefined) return undefined
        const at = readTime(value)
        if (!at) {
            refuse(
                `/${name}`,
                filterReason(
                    'An ISO 8601 time with seconds and a zone, as 2026-12-01T10:00:00Z. Write an offset as +07:00, its + as %2B in a URL.',
                    (detail) => said('run.filter.time', { detail })
                )
            )
        }
        return at ?? undefined
    }
    const since = time('since')
    const until = time('until')
    if (since && until && since > until) {
        refuse(
            '/since',
            filterReason('Must not be later than until.', (detail) => said('run.filter.order', { detail }))
        )
    }
    if (projectId === undefined) {
        // The one list across projects there is an index for (.plan/10).
        if (!statuses?.every((value) => value === WAITING))
            refuse(
                '/projectId',
                filterReason(
                    `Required, except to list every project's runs with status=${WAITING}.`,
                    (detail) => said('run.filter.project_required', { params: { status: WAITING }, detail })
                )
            )
        if (actionId !== undefined)
            refuse('/actionId', needsProject('action', 'Needs projectId: an action belongs to a project.'))
        if (environmentId !== undefined)
            refuse(
                '/environmentId',
                needsProject('environment', 'Needs projectId: an environment belongs to a project.')
            )
        if (releaseId !== undefined)
            refuse('/releaseId', needsProject('release', 'Needs projectId: a release belongs to a project.'))
        for (const name of ['source', 'requester', 'since', 'until']) {
            if (c.req.query(name) !== undefined)
                refuse(
                    `/${name}`,
                    needsProject('list', 'Needs projectId: it filters the runs of one project.')
                )
        }
    }

    const filters = { statuses, actionId, environmentId, releaseId, sources, requester, since, until }

    return { errors, projectId, ...filters }
}

const notFound = (c: Context, answer: { title: string; detail: string; words: Words }) =>
    problem(c, { status: 404, code: 'not_found', ...answer })

/** One answer for every run the person may not know of. */
const noRun = (c: Context) =>
    notFound(
        c,
        said('not_found.run_read', {
            title: 'Not found',
            detail: 'There is no such run in this organization.'
        })
    )

const noProject = (c: Context, ref: string) =>
    notFound(
        c,
        said('not_found.config_project', {
            params: { ref },
            title: 'Not found',
            detail: `There is no project ${ref} in this organization.`
        })
    )

export function runReadRoutes({ auth, store, clock, ids, log }: RunReadOptions): Hono {
    const app = new Hono()

    const namesOf = async (actors: readonly string[]) => {
        const accounts = actors.map(accountOf).filter((id) => id !== undefined)
        return new Map((await store.listUserNames(accounts)).map(({ id, name }) => [id, name]))
    }

    /** What may be done, or `closed` when that cannot be judged: a read that fails hides the buttons only. */
    async function judged<Open>(runId: string, what: string, judge: () => Promise<Open>, closed: Open) {
        try {
            return await judge()
        } catch (error) {
            const errorName = error instanceof Error ? error.name : typeof error
            log.error({ runId, errorName }, `could not judge what a person may ${what} a run`)
            return closed
        }
    }

    /** For a run that waits. A read that fails hides the buttons and the count only. */
    const approvalOf = (access: OrgAccess, run: ViewedRun, configOf: ReturnType<typeof admittedConfigs>) =>
        judged(run.id, 'decide on', () => openApproval({ store, clock, ids, auth }, access, run, configOf), {
            mine: { canApprove: false, canReject: false, blocked: NOT_JUDGED, rejectBlocked: NOT_JUDGED },
            eligible: undefined
        })

    const workOf = (access: OrgAccess, runId: string, itemId: string | undefined) =>
        judged(runId, 'do on', () => openWork(store, access, runId, itemId), {
            canTick: false,
            canFinish: false,
            canSucceed: false,
            blocked: NOT_JUDGED
        })

    async function answerRun(c: Context, access: OrgAccess, ref: RunRef, attempt = 1): Promise<Response> {
        const { orgId } = access
        const run = await store.viewRun({ orgId }, ref)
        if (!run) return noRun(c)
        // One more than shown, to know whether older ones are left out.
        const events = await store.readRunEvents({ orgId }, run.id, { last: RUN_EVENTS_SHOWN + 1 })
        const shown = events.slice(-RUN_EVENTS_SHOWN)
        const decisions = run.approvalsRequired ? await store.listRunDecisions({ orgId }, run.id) : []
        const configOf = admittedConfigs({ store, log }, orgId)
        const config = await configOf(run)
        const checklist = checklistOf(run, config)
        const names = await namesOf([
            run.actorId,
            ...shown.map(({ actor }) => actor),
            ...decisions.map(({ approverId }) => `user:${approverId}`),
            ...(checklist?.items.flatMap(({ by }) => by ?? []) ?? [])
        ])
        const waiting = run.status === 'awaiting_approval'
        let open = waiting && run.approvalsRequired > 0 ? await approvalOf(access, run, configOf) : undefined
        // A vote recorded after the run was read is in the list and not in the row's count.
        const agrees =
            decisions.filter(({ kind, decision }) => kind === 'standard' && decision === 'approved')
                .length === run.approvalsGiven
        if (open === 'moved' || (open && !agrees)) {
            // Read the whole answer again, so that its parts agree.
            if (attempt < ATTEMPTS) return answerRun(c, access, ref, attempt + 1)
            const mine = {
                canApprove: false,
                canReject: false,
                blocked: KEPT_CHANGING,
                rejectBlocked: KEPT_CHANGING
            }
            open = { mine, eligible: undefined }
        }
        const approval =
            run.approvalsRequired > 0
                ? approvalView(run, decisions, names, {
                      // A publish that changes whom a run asks expires the runs that wait, so the
                      // revision it was admitted with still says it.
                      approvers: waiting ? approversView(run, config) : null,
                      mine: open?.mine ?? null,
                      eligible: open?.eligible
                  })
                : null

        const work =
            run.status === 'running' && checklist
                ? await workOf(access, run.id, checklist.items[0]?.id)
                : null

        return c.json({
            run: {
                ...runDetail(run, config, names),
                approval,
                checklist: checklist && checklistView(checklist, names, work)
            },
            events: shown.map((event) => runEventView(event, names)),
            olderEvents: events.length > RUN_EVENTS_SHOWN
        })
    }

    app.get('/runs/:runId', describe(api.getRun))
    app.get('/runs/:runId', async (c) => {
        const allowed = await orgAccess(c, auth)
        if (!allowed.ok) return allowed.response

        return answerRun(c, allowed.access, { id: c.req.param('runId') })
    })

    // `after` pages through a history. Whoever follows a live run sends none and gets the latest page each
    // time: on Postgres an event can commit after one with a later id was read.
    app.get('/runs/:runId/events', describe(api.listRunEvents))
    app.get('/runs/:runId/events', async (c) => {
        const allowed = await orgAccess(c, auth)
        if (!allowed.ok) return allowed.response

        const after = c.req.query('after')
        const limit = Number(c.req.query('limit') ?? RUN_EVENTS_SHOWN)
        const errors: FilterError[] = []
        if (after !== undefined && !/^(0|[1-9]\d{0,14})$/.test(after))
            errors.push({ pointer: '/after', code: 'invalid', message: 'The id of an event, or 0.' })
        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT)
            errors.push({ pointer: '/limit', code: 'invalid', message: `From 1 to ${MAX_LIMIT}.` })
        if (errors.length)
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                title: 'Invalid page',
                detail: `Send limit as a whole number from 1 to ${MAX_LIMIT}, and after as the id of the last event you have.`,
                errors
            })

        const orgId = allowed.access.orgId
        const run = await store.viewRun({ orgId }, { id: c.req.param('runId') })
        if (!run) return noRun(c)
        // One more than asked, to know whether there are others.
        const page = after === undefined ? { last: limit + 1 } : { after: Number(after), limit: limit + 1 }
        const events = await store.readRunEvents({ orgId }, run.id, page)
        const shown = after === undefined ? events.slice(-limit) : events.slice(0, limit)
        const names = await namesOf(shown.map(({ actor }) => actor))

        return c.json({
            events: shown.map((event) => runEventView(event, names)),
            [after === undefined ? 'olderEvents' : 'newerEvents']: events.length > limit
        })
    })

    // Before the route of a run by its number, which would take the word for one.
    app.get('/projects/:project/runs/filters', describe(api.getRunFilters))
    app.get('/projects/:project/runs/filters', async (c) => {
        const allowed = await orgAccess(c, auth)
        if (!allowed.ok) return allowed.response

        const { orgId } = allowed.access
        const ref = c.req.param('project')
        const project = await store.findProject(orgId, ref)
        if (!project) return noProject(c, ref)

        const bounds = { look: RUNS_READ_FOR_REQUESTERS, limit: REQUESTERS_SHOWN }
        const { actorIds, more } = await store.listRequesters({ orgId }, project.id, bounds)
        const names = await namesOf(actorIds)
        const items = actorIds.map((actor) => personView(accountOf(actor) ?? actor, names))

        return c.json({ requesters: { items, more } } satisfies z.infer<typeof api.runFilters>)
    })

    app.get('/projects/:project/runs/:number', describe(api.getProjectRun))
    app.get('/projects/:project/runs/:number', async (c) => {
        const allowed = await orgAccess(c, auth)
        if (!allowed.ok) return allowed.response

        const orgId = allowed.access.orgId
        const number = c.req.param('number')
        const project = await store.findProject(orgId, c.req.param('project'))
        if (!project || !/^[1-9]\d{0,9}$/.test(number)) return noRun(c)

        return answerRun(c, allowed.access, { projectId: project.id, number: Number(number) })
    })

    app.get('/runs', describe(api.listRuns))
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
                ...filterRefusal(FILTER_NAMES, errors),
                errors
            })
        }

        const orgId = allowed.access.orgId
        const { projectId, statuses, actionId, environmentId, releaseId, sources, requester, since, until } =
            filter
        const paged = { limit: page.limit + 1, ...(page.after && { after: page.after }) }
        let query: RunListQuery = { ...paged, statuses: [WAITING] as const }
        if (projectId !== undefined) {
            const project = await store.findProject(orgId, projectId)
            if (!project) return noProject(c, projectId)
            query = {
                ...paged,
                projectId: project.id,
                ...(statuses && { statuses }),
                ...(actionId !== undefined && { actionId }),
                ...(environmentId !== undefined && { environmentId }),
                ...(releaseId !== undefined && { releaseId }),
                ...(sources && { sources }),
                ...(requester !== undefined && { actorId: actorOf(requester) }),
                ...(since && { since }),
                ...(until && { until })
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
        } satisfies z.infer<typeof api.runPage>)
    })

    return app
}
