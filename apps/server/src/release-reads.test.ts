// SPDX-License-Identifier: Apache-2.0
// Reading releases with the session (09 §13.4): the real SQLite store, with Better Auth replaced by a fake
// whose session is whatever the session cookie names.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    type NewRelease,
    parseVersion,
    type ReleaseVersion,
    uuidv7Generator,
    versionSortKey
} from '@grantgate/core'
import { openSqlite, type Store } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fakeAuth, type Person } from './auth.fixtures.ts'
import { createDescribedApp as createApp } from './openapi.fixtures.ts'
import { RELEASE_EVENTS_SHOWN } from './release-reads.ts'

const BASE = 'https://grant.test'
/** A JSON answer, read loosely: the tests say which fields they expect. */
const json = async (response: Response) => (await response.json()) as Record<string, any>
let now = new Date('2026-12-10T10:00:00Z')
const clock = { now: () => now }
const ids = uuidv7Generator(clock)

describe('reading releases over HTTP', () => {
    let dir: string
    let store: Store
    let app: ReturnType<typeof createApp>
    let people: Map<string, Person>
    let project: string
    const org = ids.next()
    const elsewhere = ids.next()

    const person = (role: string, active = org) => {
        const id = ids.next()

        people.set(id, { id, active, roles: { [active]: role } })
        return { cookie: `__Host-grant_session=${id}` }
    }

    beforeEach(async () => {
        now = new Date('2026-12-10T10:00:00Z')
        dir = mkdtempSync(join(tmpdir(), 'grant-releases-'))
        store = openSqlite(join(dir, 'grant.db'))
        people = new Map()
        project = ids.next()
        await store.createProject({ id: project, orgId: org, slug: 'shop', name: 'Shop', now })
        app = createApp({
            version: '0.0.0-test',
            baseUrl: BASE,
            identity: {
                auth: fakeAuth(people, () => now),
                setup: {
                    setup: store,
                    tokens: {
                        issue: async () => ({ token: '', hash: '' }),
                        isWellFormed: () => false,
                        hash: async () => '',
                        verify: async () => false
                    },
                    clock,
                    ids
                },
                providers: [],
                passkey: false,
                projects: { store, clock, ids, releases: store }
            }
        })
    })

    afterEach(async () => {
        await store.close()
        rmSync(dir, { recursive: true, force: true })
    })

    /** Announces `tag` a second after the one before, as CI would. */
    async function announce(tag: string, overrides: Partial<NewRelease> = {}) {
        now = new Date(now.getTime() + 1000)

        const version = parseVersion(tag, { scheme: 'semver' }) as ReleaseVersion
        const release: NewRelease = {
            id: ids.next(),
            orgId: org,
            projectId: project,
            releaseTypeId: 'web',
            tag,
            version,
            versionSort: versionSortKey(version, now),
            commitSha: '9f2c1ab4e',
            ref: `refs/tags/${tag}`,
            url: null,
            status: 'ready',
            source: 'api',
            fields: { channel: 'stable' },
            revision: 1,
            configRevisionId: ids.next(),
            announcedBy: 'token:ci',
            readyAt: now,
            createdAt: now,
            ...overrides
        }

        await store.createRelease(release, { events: [{ type: 'announced', actor: 'token:ci' }], jobs: [] })
        return release.id
    }

    const get = (path: string, headers: Record<string, string> = person('member')) =>
        app.request(`${BASE}/api/v1${path}`, { headers })
    const tags = async (response: Response) =>
        ((await json(response)).items as { tag: string }[]).map((item) => item.tag)

    it('lists a project’s releases newest first, a page at a time, for anyone in the organization', async () => {
        const first = await announce('v1.0.0')
        await announce('v1.1.0', { status: 'failed', readyAt: null })
        await announce('v1.2.0', { releaseTypeId: 'api' })

        const member = person('member')
        const all = await get('/projects/shop/releases', member)

        expect(all.status).toBe(200)
        expect(await tags(all)).toEqual(['v1.2.0', 'v1.1.0', 'v1.0.0'])

        const page = await json(await get('/projects/shop/releases?limit=2', member))
        expect(page.items.map((item: { tag: string }) => item.tag)).toEqual(['v1.2.0', 'v1.1.0'])

        const rest = await json(await get(`/projects/shop/releases?cursor=${page.nextCursor}`, member))
        expect(rest).toEqual({
            items: [
                {
                    id: first,
                    projectId: project,
                    type: 'web',
                    tag: 'v1.0.0',
                    version: '1.0.0',
                    commitSha: '9f2c1ab4e',
                    ref: 'refs/tags/v1.0.0',
                    url: null,
                    status: 'ready',
                    revision: 1,
                    fields: { channel: 'stable' },
                    authors: [],
                    buildUrl: null,
                    changesCount: 0,
                    readyAt: '2026-12-10T10:00:01.000Z',
                    createdAt: '2026-12-10T10:00:01.000Z',
                    updatedAt: '2026-12-10T10:00:01.000Z',
                    source: 'api',
                    announcedBy: 'token:ci',
                    supersededBy: null,
                    ran: {
                        runs: [],
                        onlyWithoutEnvironment: false,
                        unfinished: false,
                        olderRunsNotRead: false
                    }
                }
            ],
            nextCursor: null
        })

        // By id as well as by slug, as every project route.
        expect(await tags(await get(`/projects/${project}/releases?type=web`, member))).toEqual([
            'v1.1.0',
            'v1.0.0'
        ])
        expect(await tags(await get('/projects/shop/releases?status=ready,building', member))).toEqual([
            'v1.2.0',
            'v1.0.0'
        ])
        expect(await tags(await get('/projects/shop/releases?q=%20V1.1%20', member))).toEqual(['v1.1.0'])
        // An empty search finds every release.
        expect(await tags(await get('/projects/shop/releases?q=%20', member))).toHaveLength(3)
    })

    it('says which filter or page is wrong', async () => {
        const member = person('member')
        const errors = async (query: string) => {
            const response = await get(`/projects/shop/releases?${query}`, member)

            expect(response.status).toBe(422)
            return ((await json(response)).errors as { pointer: string }[]).map((error) => error.pointer)
        }

        expect(await errors('status=ready,shipped')).toEqual(['/status'])
        expect(await errors('status=')).toEqual(['/status'])
        expect(await errors(`q=${'a'.repeat(256)}`)).toEqual(['/q'])
        expect(await errors('type=')).toEqual(['/type'])
        expect(await errors('limit=0')).toEqual(['/limit'])
        expect(await errors('cursor=bm9wZQ')).toEqual(['/cursor'])
        expect(await errors(`cursor=${Buffer.from('["yesterday","x"]').toString('base64url')}`)).toEqual([
            '/cursor'
        ])
        // A position names a release by its UUID: text order would differ between the databases.
        const at = '2026-12-10T10:00:00.000Z'
        expect(
            await errors(`cursor=${Buffer.from(JSON.stringify([at, 'zzz'])).toString('base64url')}`)
        ).toEqual(['/cursor'])
        // Postgres cannot compare U+0000 (or half of a surrogate pair), and no tag or type has one.
        expect(await errors('q=v1%00')).toEqual(['/q'])
        expect(await errors('type=web%00')).toEqual(['/type'])

        const why = async (query: string) => {
            const { words } = await json(await get(`/projects/shop/releases?${query}`, member))

            return (words as { detail: { id: string }[] }).detail.at(-1)?.id
        }
        expect(await why('type=')).toBe('release.filter.type')
        expect(await why('q=v1%00')).toBe('release.filter.unstorable')

        // The answer names each filter to change, as the dashboard calls it.
        const refused = await json(
            await get(`/projects/shop/releases?status=shipped&q=${'a'.repeat(256)}`, member)
        )
        expect(refused.detail).toBe(
            'Change Status (One or more of building, ready, failed, superseded, withdrawn, separated by commas) and Tag (At most 255 characters), then list again.'
        )
        expect(refused.words).toEqual({
            title: [{ id: 'filter.heading' }],
            detail: [
                { id: 'filter.change' },
                { id: 'filter.named', params: { filter: 'status' } },
                {
                    id: 'release.filter.status',
                    params: { statuses: ['building', 'ready', 'failed', 'superseded', 'withdrawn'] }
                },
                { id: 'filter.named', params: { filter: 'q' } },
                { id: 'release.filter.search', params: { max: 255 } }
            ]
        })
    })

    it('lists every problem with a request at once, and searches for what is left of a tag once trimmed', async () => {
        await announce('v1.0.0')
        const member = person('member')
        const refused = await get('/projects/shop/releases?limit=0&status=shipped', member)
        const body = await json(refused)

        expect(refused.status).toBe(422)
        expect(body.errors.map((error: { pointer: string }) => error.pointer)).toEqual(['/limit', '/status'])
        expect(body.detail).toMatch(/^Change limit \(From 1 to 200\) and Status \(One or more of/)
        // The page's own refusals keep the words they have.
        expect(body.words.detail.slice(1, 4)).toMatchObject([
            { id: 'filter.named', params: { filter: 'limit' } },
            { id: 'validation.page_limit' },
            { id: 'filter.named', params: { filter: 'status' } }
        ])
        // Spaces around a search are no part of it, nor of its length.
        expect((await get(`/projects/shop/releases?q=${'a'.repeat(255)}%20`, member)).status).toBe(200)
    })

    it('pages past a release dated before 2000, by the cursor it gave', async () => {
        await announce('v1.0.0', { createdAt: new Date(0), readyAt: new Date(0) })
        await announce('v1.1.0', { createdAt: new Date(0), readyAt: new Date(0) })
        await announce('v1.2.0')
        const member = person('member')
        const first = await json(await get('/projects/shop/releases?limit=2', member))
        const next = await get(`/projects/shop/releases?limit=2&cursor=${first.nextCursor}`, member)

        expect(next.status).toBe(200)
        expect(await tags(next)).toHaveLength(1)
    })

    it('takes a cursor whose id is in capitals as the same position', async () => {
        await announce('v1.0.0')
        await announce('v1.1.0')
        const member = person('member')
        const page = await json(await get('/projects/shop/releases?limit=1', member))
        const [at, id] = JSON.parse(Buffer.from(page.nextCursor, 'base64url').toString()) as [string, string]
        const shouted = Buffer.from(JSON.stringify([at, id.toUpperCase()])).toString('base64url')

        expect(await tags(await get(`/projects/shop/releases?cursor=${shouted}`, member))).toEqual(['v1.0.0'])
    })

    it('shows a release with its project and its latest events, oldest first', async () => {
        const id = await announce('v1.0.0')

        for (let at = 1; at < RELEASE_EVENTS_SHOWN + 5; at += 1) {
            now = new Date(now.getTime() + 1000)

            const current = await store.getRelease({ orgId: org }, id)
            await store.updateRelease(
                { orgId: org },
                {
                    id,
                    expected: { rowVersion: current?.rowVersion as number },
                    set: { revision: at + 1 },
                    now
                },
                {
                    events: [{ type: 'reannounced', actor: 'token:ci', payload: { revision: at + 1 } }],
                    jobs: []
                }
            )
        }

        const response = await get(`/releases/${id.toUpperCase()}`)
        const body = await json(response)

        expect(response.status).toBe(200)
        expect(body.release).toMatchObject({ id, tag: 'v1.0.0', revision: RELEASE_EVENTS_SHOWN + 5 })
        expect(body.project).toEqual({ id: project, slug: 'shop', name: 'Shop' })
        expect(body.events).toHaveLength(RELEASE_EVENTS_SHOWN)
        expect(body.events[0]).toMatchObject({
            type: 'reannounced',
            actor: 'token:ci',
            payload: { revision: 6 }
        })
        expect(body.events.at(-1)).toMatchObject({ payload: { revision: RELEASE_EVENTS_SHOWN + 5 } })
        expect(body.olderEvents).toBe(true)

        // All of a release's events, when they fit.
        const fresh = await json(await get(`/releases/${await announce('v2.0.0')}`))
        expect(fresh.events.map((event: { type: string }) => event.type)).toEqual(['announced'])
        expect(fresh.olderEvents).toBe(false)
    })

    // Of the words as they were sent, an e-mail address among them: a guess at one could be tried against it.
    it('leaves out of a deploy result what tells its report from another', async () => {
        const id = await announce('v1.0.0')
        const result = { report: 'f'.repeat(32), status: 'failed', title: 'Rolled back' } as const
        await store.addExternalResult({ orgId: org }, id, result, 'system:legacy_shim', now, new Date(0))

        const body = await json(await get(`/releases/${id}`))

        expect(body.events.at(-1)).toMatchObject({ type: 'external_result' })
        expect(body.events.at(-1).payload).toEqual({ status: 'failed', title: 'Rolled back' })
    })

    it('shows the changes and build link of a release, and no changes in a list', async () => {
        const change = {
            sha: 'a1b2c3d',
            message: 'Fix the cart',
            authorName: 'Ann',
            authorLogin: null,
            prNumber: 12,
            prUrl: 'https://scm.acme.test/pr/12',
            issueKeys: ['WEB-1'],
            committedAt: new Date('2026-12-01T10:00:00Z')
        }
        const unnamed = { ...change, authorName: null, prNumber: null, prUrl: null, committedAt: null }
        const buildUrl = 'https://ci.acme.test/1'
        const id = await announce('v1.0.0', { changes: [change, unnamed], changesCount: 700, buildUrl })
        const body = await json(await get(`/releases/${id}`))
        const shown = {
            sha: 'a1b2c3d',
            message: 'Fix the cart',
            author: { name: 'Ann', login: null },
            pr: 12,
            prUrl: 'https://scm.acme.test/pr/12',
            issues: ['WEB-1'],
            committedAt: '2026-12-01T10:00:00.000Z'
        }

        expect(body.changes).toEqual([
            shown,
            { ...shown, author: null, pr: null, prUrl: null, committedAt: null }
        ])
        expect(body.release).toMatchObject({ buildUrl, changesCount: 700 })

        const page = await json(await get('/projects/shop/releases'))

        expect(page.items[0]).toMatchObject({ buildUrl, changesCount: 700 })
        expect(page.items[0]).not.toHaveProperty('changes')
    })

    it('finds nothing of another organization, and asks who is reading', async () => {
        const id = await announce('v1.0.0')
        const outsider = person('owner', elsewhere)

        expect((await get('/projects/shop/releases', outsider)).status).toBe(404)
        expect((await get(`/releases/${id}`, outsider)).status).toBe(404)
        expect((await get('/releases/nope')).status).toBe(404)
        expect((await get('/projects/nope/releases')).status).toBe(404)
        for (const [path, words] of [
            ['/projects/nope/releases', { id: 'not_found.config_project', params: { ref: 'nope' } }],
            ['/releases/nope', { id: 'not_found.release_actions' }]
        ] as const) {
            expect(await json(await get(path))).toMatchObject({ code: 'not_found', words })
        }
        expect((await get('/projects/shop%00/releases')).status).toBe(404)
        expect((await get('/projects/shop/releases', {})).status).toBe(401)
        expect((await get(`/releases/${id}`, {})).status).toBe(401)
    })
})
