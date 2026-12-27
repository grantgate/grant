// SPDX-License-Identifier: Apache-2.0
// The blocks of an organization's front page on SQLite.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { z } from 'zod'
import type { environmentMatrix, runningNow } from './overview.docs.ts'
import { type OverviewOptions, RUNNING_SHOWN } from './overview.ts'
import {
    answer,
    appFor,
    BASE,
    exec,
    ids,
    orgId,
    person,
    projectId,
    publish,
    releaseId,
    requester,
    requestTime,
    setUp,
    start,
    store,
    tearDown,
    waiting
} from './run-decision.fixtures.ts'

beforeEach(setUp)
afterEach(tearDown)

const log = { error: () => {} }
const build = (over: Partial<OverviewOptions['store']> = {}) =>
    appFor({ overview: { store: { ...store, ...over }, log } })

async function block<Body>(path: string, { by = requester as string | null, app = build() } = {}) {
    const response = await app.request(`${BASE}/api/v1/overview${path}`, {
        headers: { ...(by && { cookie: `__Host-grant_session=${by}` }) }
    })
    return { http: response.status, headers: response.headers, body: (await response.json()) as Body }
}
const running = (options = {}) => block<z.infer<typeof runningNow>>('/running', options)

/** A run that was not asked to be approved: it is queued. */
async function queued() {
    await publish({ action: { guards: {} } })
    const started = await answer(start())
    expect(started).toMatchObject({ http: 201, run: { status: 'queued' } })
    return started.run?.id as string
}

describe('what is running now', () => {
    it('gives the queued and running runs, named as the list of runs names them, and no other', async () => {
        await waiting()
        exec("UPDATE run SET status = 'rejected'")
        await waiting()
        const id = await queued()

        const { http, headers, body } = await running()

        expect([http, headers.get('cache-control')]).toEqual([200, 'no-store'])
        expect(body.more).toBe(false)
        expect(body.items).toEqual([
            expect.objectContaining({
                id,
                status: 'queued',
                action: expect.objectContaining({ id: 'ship', label: 'Ship' }),
                release: expect.objectContaining({ id: releaseId, tag: 'v1.2.0' }),
                requester: expect.objectContaining({ name: 'A' })
            })
        ])
        exec("UPDATE run SET status = 'running' WHERE id = ?", id)
        expect((await running()).body.items).toMatchObject([{ id, status: 'running' }])
    })

    it('says that there are more than it gives', async () => {
        await queued()
        const [one] = await store.listActiveRuns({ orgId }, 1)
        const many = Array.from({ length: RUNNING_SHOWN + 1 }, () => ({ ...one, id: ids.next() }))

        const { body } = await running({ app: build({ listActiveRuns: async () => many as never }) })

        expect([body.items.length, body.more]).toEqual([RUNNING_SHOWN, true])
    })

    it('is for members of the organization, each of their own', async () => {
        await queued()

        expect((await running({ by: null })).http).toBe(401)
        expect((await running({ by: person('owner', { org: ids.next() }) })).body.items).toEqual([])
    })
})

describe('what is in each environment', () => {
    const environments = (query = '', options = {}) =>
        block<z.infer<typeof environmentMatrix>>(`/environments${query}`, options)
    const project = async (slug: string, org = orgId) => {
        const id = ids.next()
        await store.createProject({ id, orgId: org, slug, name: slug, now: requestTime })
        return id
    }

    it('gives each project its published environments, what succeeded there last and the newest run', async () => {
        await publish({ action: { guards: {} }, environments: [{ id: 'production', name: 'Production' }] })
        const done = (await answer(start())).run?.id as string
        const finishedAt = new Date().toISOString()
        exec("UPDATE run SET status = 'succeeded', finished_at = ? WHERE id = ?", finishedAt, done)

        const { http, headers, body } = await environments()

        expect([http, headers.get('cache-control'), body.nextCursor]).toEqual([200, 'no-store', null])
        const newest = { id: done, number: 1, status: 'succeeded', createdAt: expect.any(String) }
        expect(body.items).toEqual([
            {
                id: projectId,
                slug: 'web',
                name: 'Web',
                environments: [
                    {
                        id: 'staging',
                        name: 'Staging',
                        color: expect.any(String),
                        protected: false,
                        lastSucceeded: {
                            run: { id: done, number: 1, finishedAt },
                            release: { id: releaseId, tag: 'v1.2.0', version: '1.2.0' }
                        },
                        newest
                    },
                    expect.objectContaining({ id: 'production', lastSucceeded: null, newest: null })
                ]
            }
        ])
    })

    it('pages the projects by slug, leaves out archived ones and shows the unpublished with nothing', async () => {
        await project('app')
        const old = await project('old')
        await store.setProjectArchived(orgId, old, true, requestTime)

        const first = await environments('?limit=1')
        const second = await environments(`?limit=1&cursor=${first.body.nextCursor}`)

        expect(first.body.items).toEqual([expect.objectContaining({ slug: 'app', environments: [] })])
        expect(second.body.items.map(({ slug }) => slug)).toEqual(['web'])
        expect(second.body.nextCursor).toBeNull()
        expect((await environments('?limit=0')).http).toBe(422)
        expect((await environments('?cursor=nope')).http).toBe(422)
    })

    it('is for members of the organization, each of their own', async () => {
        expect((await environments('', { by: null })).http).toBe(401)
        const outsider = { by: person('owner', { org: ids.next() }) }
        expect((await environments('', outsider)).body.items).toEqual([])
    })
})
