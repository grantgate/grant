// SPDX-License-Identifier: Apache-2.0
// The front page of an organization, one route for each block so that one can fail alone. Every member of the
// organization reads it, as they read its runs.

import type { ConfigStore, PlaceRuns, RunReadStore } from '@grantgate/db'
import { Hono } from 'hono'
import type { z } from 'zod'
import { describe } from './api-docs.ts'
import { type OrgAuth, orgAccess } from './org-access.ts'
import * as api from './overview.docs.ts'
import { type NeedsPorts, needsYou } from './overview-needs.ts'
import { cursorText, readPage, writeCursor } from './paging.ts'
import { accountOf, admittedConfigs, runView } from './run-view.ts'

/** How many runs that go on are shown. */
export const RUNNING_SHOWN = 50

export interface OverviewOptions extends NeedsPorts {
    auth: OrgAuth
    store: NeedsPorts['store'] &
        Pick<RunReadStore, 'listPlaceRuns'> &
        Pick<ConfigStore, 'listProjects' | 'listEnvironments'>
}

const keyOf = (projectId: string, environmentId: string) => `${projectId} ${environmentId}`

/** A place's cell of the matrix, as the API gives it. */
function cell(said: PlaceRuns | undefined) {
    const { lastSucceeded, newest } = said ?? { lastSucceeded: null, newest: null }

    return {
        lastSucceeded: lastSucceeded && {
            run: {
                id: lastSucceeded.run.id,
                number: lastSucceeded.run.number,
                finishedAt: lastSucceeded.run.finishedAt.toISOString()
            },
            release: lastSucceeded.release
        },
        newest: newest && { ...newest, createdAt: newest.createdAt.toISOString() }
    }
}

export function overviewRoutes({ auth, ...ports }: OverviewOptions): Hono {
    const { store, log } = ports
    const app = new Hono()

    app.get('/needs-you', describe(api.overviewNeedsYou))
    app.get('/needs-you', async (c) => {
        c.header('cache-control', 'no-store')
        const allowed = await orgAccess(c, auth)
        if (!allowed.ok) return allowed.response
        const found = await needsYou(ports, allowed.access)

        return c.json(found satisfies z.infer<typeof api.needsYouList>)
    })

    app.get('/running', describe(api.overviewRunning))
    app.get('/running', async (c) => {
        c.header('cache-control', 'no-store')
        const allowed = await orgAccess(c, auth)
        if (!allowed.ok) return allowed.response
        const { orgId } = allowed.access
        const rows = await store.listActiveRuns({ orgId }, RUNNING_SHOWN + 1)
        const shown = rows.slice(0, RUNNING_SHOWN)
        const accounts = shown.map(({ actorId }) => accountOf(actorId)).filter((id) => id !== undefined)
        const names = new Map((await store.listUserNames(accounts)).map(({ id, name }) => [id, name]))
        const configOf = admittedConfigs({ store, log }, orgId)
        const items = []
        for (const run of shown) items.push(runView(run, await configOf(run), names))

        return c.json({ items, more: rows.length > RUNNING_SHOWN } satisfies z.infer<typeof api.runningNow>)
    })

    app.get('/environments', describe(api.overviewEnvironments))
    app.get('/environments', async (c) => {
        c.header('cache-control', 'no-store')
        const allowed = await orgAccess(c, auth)
        if (!allowed.ok) return allowed.response
        const page = readPage(c, ([slug]) => cursorText(slug))
        if (!page.ok) return page.response
        const { orgId } = allowed.access
        const { limit, after } = page
        const rows = await store.listProjects(orgId, {
            limit: limit + 1,
            unarchived: true,
            ...(after && { after })
        })
        const projects = rows.slice(0, limit)
        const ids = projects.map(({ id }) => id)
        const environments = await store.listEnvironments({ orgId }, ids)
        const asked = environments.map(({ projectId, id }) => ({ projectId, environmentId: id }))
        const runs = await store.listPlaceRuns({ orgId }, asked)
        const said = new Map(runs.map((each) => [keyOf(each.projectId, each.environmentId), each]))
        const items = projects.map(({ id, slug, name }) => ({
            id,
            slug,
            name,
            environments: environments
                .filter(({ projectId }) => projectId === id)
                .map((environment) => ({
                    id: environment.id,
                    name: environment.name,
                    color: environment.color,
                    protected: environment.protected,
                    ...cell(said.get(keyOf(id, environment.id)))
                }))
        }))
        const last = projects.at(-1)

        return c.json({
            items,
            nextCursor: rows.length > limit && last ? writeCursor([last.slug]) : null
        } satisfies z.infer<typeof api.environmentMatrix>)
    })

    return app
}
