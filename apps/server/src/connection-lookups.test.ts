// SPDX-License-Identifier: Apache-2.0
// A connection's lists over HTTP (.plan/09 §13.3, 11 D-11.11): the real SQLite store, vault and GitHub
// connector against the fake GitHub. Who may read which list, what is kept of it, how often the provider is
// asked, and what is said when it refuses.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProjectRole } from '@grantgate/config-model'
import {
    createTestContext,
    type FakeGitHub,
    type FakeRepo,
    fakeGitHub
} from '@grantgate/connector-sdk/testing'
import { uuidv7Generator } from '@grantgate/core'
import { type ConnectionRow, openSqlite, type Store } from '@grantgate/db'
import type { Joined, Words } from '@grantgate/words'
import { untold } from '@grantgate/words/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeAuth, type Person, seatMember } from './auth.fixtures.ts'
import { lookupWith } from './connection-lookups.ts'
import { connectorLogger, memoryKv } from './connector-runtime.ts'
import { MODULES } from './connectors.ts'
import { capturedLog } from './leak.fixtures.ts'
import { createDescribedApp as createApp } from './openapi.fixtures.ts'
import { asIfSent } from './rate-limit.fixtures.ts'
import { createSecretVault } from './secret-vault.ts'

vi.mock('./rate-limit.ts', async (original) =>
    (await import('./rate-limit.fixtures.ts')).watchedRateLimit(original)
)

const BASE = 'https://grant.test'
const START = new Date('2026-12-26T10:00:00Z')
let now = START
const clock = { now: () => now }
const ids = uuidv7Generator(clock)
const vault = createSecretVault([Buffer.alloc(32, 7).toString('base64')])

const repo = (more: Partial<FakeRepo> = {}): FakeRepo => ({ installationId: 41, workflows: {}, ...more })

const REPOS = {
    'acme/shop': repo({
        private: true,
        workflows: { 'deploy.yml': { name: 'Deploy' } },
        branches: ['main', 'release/1', 'release/2'],
        tags: ['v1.0.0']
    }),
    'acme/site': repo()
}

type List = { items: { value: string; label: string; description?: string }[]; incomplete: boolean }

describe('a connection’s lists over HTTP', () => {
    let dir: string
    let store: Store
    let fake: FakeGitHub
    let app: ReturnType<typeof createApp>
    let people: Map<string, Person>
    let captured: ReturnType<typeof capturedLog>
    let http: ReturnType<typeof createTestContext>['http']
    /** What an answer of GitHub’s waits for before Grant has it. */
    let held: (url: string) => Promise<void> | undefined
    /** Whether the store says that connections are turned off. */
    let off: boolean
    const org = ids.next()
    const otherOrg = ids.next()

    const person = (roles: Record<string, string>, active = org) => {
        const id = ids.next()

        people.set(id, { id, active, roles })
        return { id, cookie: `__Host-grant_session=${id}`, origin: BASE }
    }

    type Who = ReturnType<typeof person>

    const call = (who: Who | undefined, method: string, path: string, body?: unknown) =>
        app.request(`${BASE}/api/v1${path}`, {
            method,
            headers: {
                ...(who && { cookie: who.cookie, origin: who.origin }),
                'content-type': 'application/json'
            },
            ...(body !== undefined && { body: JSON.stringify(body) })
        })

    const list = (who: Who | undefined, connection: string, path: string) =>
        call(who, 'GET', `/connections/${connection}/lookup/${path}`)

    /** The values of a list that was answered. */
    const values = async (response: Response) => {
        expect(response.status).toBe(200)
        return ((await response.json()) as List).items.map((item) => item.value)
    }

    /** A refusal, once it is seen to tell nothing beside its English. */
    const refusal = async (response: Response) => {
        const body = (await response.json()) as {
            code: string
            detail: string
            hint?: string
            words?: Words | Joined
        }

        // A connector names its sentences as messages; the answer carries the first as its detail.
        expect(untold({ ...body, message: body.detail }), body.detail).toEqual([])

        return { status: response.status, ...body }
    }

    /** How many requests GitHub has had. */
    const asked = () => http.recorder.requests.length

    const connect = async (who: Who, config: Record<string, unknown> = {}) => {
        const response = await call(who, 'POST', '/connections', {
            kind: 'github',
            name: `GitHub ${ids.next()}`,
            config: { clientId: fake.clientId, apiUrl: fake.url, ...config },
            secrets: { PRIVATE_KEY: fake.privateKeyPem }
        })

        expect(response.status).toBe(201)
        return ((await response.json()) as { id: string }).id
    }

    const project = async (owner: Who, slug: string) => {
        // Creating a project takes a membership in the database, not only in the session.
        seatMember(store, { id: ids.next(), userId: owner.id, organizationId: org, role: 'owner' })
        const response = await call(owner, 'POST', '/projects', { slug, name: slug })

        expect(response.status).toBe(201)
        return ((await response.json()) as { id: string }).id
    }

    /** A member of the organization holding `role` in the project. */
    const holding = async (projectId: string, role: ProjectRole) => {
        const who = person({ [org]: 'member' })

        await store.setProjectRoles(
            { orgId: org },
            { projectId, userId: who.id, roles: [role], expiresAt: null, ids: [ids.next()], by: who.id, now }
        )
        return who
    }

    const start = async (repos: Record<string, FakeRepo> = REPOS) => {
        fake = await fakeGitHub({
            now: () => now,
            repos,
            permissions: { actions: 'write', contents: 'read', metadata: 'read' }
        })
        http = createTestContext({ fakes: [fake] }).http
        const runtime = {
            store,
            vault,
            http: async (...[input, init]: Parameters<typeof http>) => {
                const response = await http(input, init)
                await held(String(input))
                return response
            },
            baseUrl: BASE,
            clock,
            log: connectorLogger(captured.log),
            kv: memoryKv(clock)
        }
        const connections: Store = {
            ...store,
            getConnection: async (scope, id): Promise<ConnectionRow | undefined> => {
                const row = await store.getConnection(scope, id)

                return row && off ? { ...row, status: 'disabled' } : row
            }
        }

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
                projects: { store, clock, ids },
                connections: {
                    store: connections,
                    vault,
                    clock,
                    ids,
                    lookup: lookupWith(runtime, MODULES),
                    log: connectorLogger(captured.log)
                }
            }
        })
    }

    beforeEach(async () => {
        now = START
        off = false
        held = () => undefined
        dir = mkdtempSync(join(tmpdir(), 'grant-lookups-'))
        store = openSqlite(join(dir, 'grant.db'))
        people = new Map()
        captured = capturedLog()
        await start()
    })

    afterEach(async () => {
        await store.close()
        rmSync(dir, { recursive: true, force: true })
    })

    it('lists the repositories for the organization’s owners and admins, for no cache to keep', async () => {
        const owner = person({ [org]: 'owner' })
        const id = await connect(owner)

        for (const who of [owner, person({ [org]: 'admin' })]) {
            const response = await list(who, id, 'repos')

            expect(response.headers.get('cache-control')).toBe('no-store')
            expect(await response.json()).toEqual({
                items: [
                    { value: 'acme/shop', label: 'acme/shop', description: 'private, default branch main' },
                    { value: 'acme/site', label: 'acme/site', description: 'default branch main' }
                ],
                incomplete: false
            })
        }
    })

    it('lists one repository’s own for who configures the project they name', async () => {
        const owner = person({ [org]: 'owner' })
        const id = await connect(owner)
        const web = await project(owner, 'web')
        const builder = await holding(web, 'builder')

        for (const ref of [web, 'web']) {
            expect(await values(await list(builder, id, `workflows?project=${ref}&repo=acme/shop`))).toEqual([
                'deploy.yml'
            ])
        }

        expect(await values(await list(builder, id, 'branches?project=web&repo=acme/shop'))).toHaveLength(3)
        expect(await values(await list(builder, id, 'tags?project=web&repo=acme/shop'))).toEqual(['v1.0.0'])
    })

    it('does not list every repository for who configures a project only, and says what to do', async () => {
        const owner = person({ [org]: 'owner' })
        const id = await connect(owner)
        const admin = await holding(await project(owner, 'web'), 'project_admin')
        // Read and kept for someone who may: that opens it to no one else.
        await list(owner, id, 'repos')

        const refused = await refusal(await list(admin, id, 'repos?project=web'))

        expect(refused).toMatchObject({
            status: 403,
            code: 'auth.forbidden',
            words: { id: 'auth.forbidden.lookup_wide' }
        })
        expect(refused.detail).toContain('Type the repository as owner/name')
    })

    it.each<[string, string]>([
        ['names no project', 'branches?repo=acme/shop'],
        ['names a project they do not configure', 'branches?project=other&repo=acme/shop'],
        ['names a project that does not exist', 'branches?project=nothing&repo=acme/shop']
    ])('refuses a member who %s, whether the connection is there or not', async (_, path) => {
        const owner = person({ [org]: 'owner' })
        const id = await connect(owner)
        const builder = await holding(await project(owner, 'web'), 'builder')
        await project(owner, 'other')
        await list(owner, id, 'branches?repo=acme/shop')
        const before = asked()

        for (const connection of [id, ids.next()]) {
            // The same sentence whether the connection is there or not.
            expect(await refusal(await list(builder, connection, path))).toMatchObject({
                status: 403,
                code: 'auth.forbidden',
                words: { id: 'auth.forbidden.lookup_project' }
            })
        }

        expect(asked()).toBe(before)
    })

    it.each<ProjectRole>(['deployer', 'approver', 'viewer'])(
        'refuses the %s of the project',
        async (role) => {
            const owner = person({ [org]: 'owner' })
            const id = await connect(owner)
            const who = await holding(await project(owner, 'web'), role)

            expect((await list(who, id, 'branches?project=web&repo=acme/shop')).status).toBe(403)
        }
    )

    /** Which projects may use the connection, as it was just made. */
    const limit = async (id: string, projectIds: string[] | null, protectedOnly = false) =>
        expect(
            await store.updateConnection(
                { orgId: org },
                { id, expectedRowVersion: 1, projectIds, protectedOnly, by: ids.next(), now }
            )
        ).toMatchObject({ status: 'updated' })

    it.each(['builder', 'owner', 'admin'] as const)(
        'refuses the %s who names a project that may not use it, before GitHub or what is kept',
        async (role) => {
            const owner = person({ [org]: 'owner' })
            const id = await connect(owner)
            const web = await project(owner, 'web')
            const other = await project(owner, 'other')
            const who = role === 'builder' ? await holding(web, 'builder') : person({ [org]: role })
            const path = 'branches?project=web&repo=acme/shop'

            await limit(id, [other])
            // Never asked yet, then kept for who may: neither is answered.
            const before = asked()
            expect(await refusal(await list(who, id, path))).toMatchObject({
                status: 403,
                code: 'connection.not_allowed'
            })
            expect(asked()).toBe(before)

            await values(await list(owner, id, 'branches?project=other&repo=acme/shop'))
            const kept = asked()
            expect(await refusal(await list(who, id, path))).toMatchObject({
                status: 403,
                code: 'connection.not_allowed'
            })
            expect(asked()).toBe(kept)
        }
    )

    // A list is of no environment, and an owner or admin who names no project is judged by none.
    it('lists for the project it allows, and for who names none', async () => {
        const owner = person({ [org]: 'owner' })
        const id = await connect(owner)
        const web = await project(owner, 'web')

        await limit(id, [web], true)
        expect(await values(await list(owner, id, 'branches?project=web&repo=acme/shop'))).toHaveLength(3)
        expect(
            await values(await list(await holding(web, 'builder'), id, 'tags?project=web&repo=acme/shop'))
        ).toEqual(['v1.0.0'])

        await store.updateConnection(
            { orgId: org },
            { id, expectedRowVersion: 2, projectIds: [], by: ids.next(), now }
        )
        expect(await values(await list(owner, id, 'repos'))).toHaveLength(2)
    })

    it('knows nothing of a project that is not there, also for an owner', async () => {
        const owner = person({ [org]: 'owner' })
        const id = await connect(owner)

        expect(await refusal(await list(owner, id, 'repos?project=nothing'))).toMatchObject({
            status: 404,
            code: 'not_found',
            words: { id: 'not_found.project' }
        })
        expect(asked()).toBe(0)
    })

    it('answers 401 to who is not signed in', async () => {
        const id = await connect(person({ [org]: 'owner' }))

        expect((await list(undefined, id, 'repos')).status).toBe(401)
    })

    it('knows nothing of another organization’s connection', async () => {
        const id = await connect(person({ [org]: 'owner' }))
        const outsider = person({ [otherOrg]: 'owner' }, otherOrg)

        const theirs = await refusal(await list(outsider, id, 'repos'))
        const none = await refusal(await list(outsider, ids.next(), 'repos'))

        expect(theirs).toMatchObject({
            status: 404,
            code: 'not_found',
            words: { id: 'not_found.connection' }
        })
        expect([theirs.detail, theirs.words]).toEqual([none.detail, none.words])
        expect(asked()).toBe(0)
    })

    it('answers from memory for a minute, to the same question of the same version', async () => {
        const owner = person({ [org]: 'owner' })
        const id = await connect(owner)
        await list(owner, id, 'repos')
        const first = asked()

        await list(owner, id, 'repos')
        expect(asked()).toBe(first)

        now = new Date(START.getTime() + 60_000)
        await list(owner, id, 'repos')
        const second = asked()
        expect(second).toBeGreaterThan(first)

        // Changed since: nothing read with what it was is answered.
        const renamed = await call(owner, 'PATCH', `/connections/${id}`, { rowVersion: 1, name: 'renamed' })
        expect(renamed.status).toBe(200)
        await list(owner, id, 'repos')
        expect(asked()).toBeGreaterThan(second)
    })

    it('says a connection is off rather than answering what it kept', async () => {
        const owner = person({ [org]: 'owner' })
        const id = await connect(owner)
        await list(owner, id, 'repos')
        off = true

        expect(await refusal(await list(owner, id, 'repos'))).toMatchObject({
            status: 409,
            code: 'connection.disabled',
            words: { id: 'connection.disabled.lookup' }
        })
    })

    it('asks GitHub once for those who ask at the same time', async () => {
        const owner = person({ [org]: 'owner' })
        const id = await connect(owner)

        const answered = await Promise.all([list(owner, id, 'repos'), list(owner, id, 'repos')])

        expect(answered.map((response) => response.status)).toEqual([200, 200])
        expect(
            http.recorder.requests.filter((request) => request.url.includes('/installation/repositories'))
        ).toHaveLength(1)
    })

    it('keeps no failure', async () => {
        const owner = person({ [org]: 'owner' })
        const id = await connect(owner)
        fake.failNext('branches', { status: 502 })

        expect(await refusal(await list(owner, id, 'branches?repo=acme/shop'))).toMatchObject({
            status: 502,
            code: 'lookup.unavailable'
        })
        expect(await values(await list(owner, id, 'branches?repo=acme/shop'))).toHaveLength(3)
    })

    it('does not ask again before GitHub’s wait is over, unless the connection has changed', async () => {
        const owner = person({ [org]: 'owner' })
        const id = await connect(owner)
        const limited = { status: 429, headers: { 'retry-after': '30' } }
        fake.failNext('installations', limited)

        const refused = await list(owner, id, 'repos')
        expect([refused.headers.get('retry-after'), await refusal(refused)]).toEqual([
            '30',
            expect.objectContaining({ status: 429, code: 'lookup.rate_limited' })
        ])
        const before = asked()

        now = new Date(START.getTime() + 20_000)
        const still = await list(owner, id, 'branches?repo=acme/shop')
        expect([still.status, still.headers.get('retry-after')]).toEqual([429, '10'])
        expect(asked()).toBe(before)

        now = new Date(START.getTime() + 30_000)
        expect((await list(owner, id, 'repos')).status).toBe(200)

        fake.failNext('branches', limited)
        await list(owner, id, 'branches?repo=acme/shop')
        expect((await list(owner, id, 'tags?repo=acme/shop')).status).toBe(429)
        await call(owner, 'PATCH', `/connections/${id}`, { rowVersion: 1, name: 'renamed' })
        expect((await list(owner, id, 'tags?repo=acme/shop')).status).toBe(200)
    })

    /** An installation’s own limit, spent: it starts again in two minutes. */
    const spent = {
        status: 403,
        headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(START.getTime() / 1000 + 120)
        },
        body: { message: 'API rate limit exceeded' }
    }

    it('waits out one installation’s limit for that owner’s repositories alone', async () => {
        await start({ ...REPOS, 'beta/app': repo({ installationId: 42 }) })
        const owner = person({ [org]: 'owner' })
        const id = await connect(owner)
        fake.failNext('branches', spent)
        expect((await list(owner, id, 'branches?repo=acme/shop')).status).toBe(429)
        const before = asked()

        for (const path of ['tags?repo=acme/shop', 'branches?repo=acme/site', 'branches?repo=ACME/shop']) {
            const paused = await list(owner, id, path)
            expect([paused.status, paused.headers.get('retry-after')]).toEqual([429, '120'])
        }

        expect(asked()).toBe(before)
        expect((await list(owner, id, 'branches?repo=beta/app')).status).toBe(200)
        expect((await list(owner, id, 'repos')).status).toBe(200)
        now = new Date(START.getTime() + 120_000)
        expect((await list(owner, id, 'tags?repo=acme/shop')).status).toBe(200)
    })

    it('keeps the longer wait when a shorter one is answered after it', async () => {
        const owner = person({ [org]: 'owner' })
        const id = await connect(owner)
        let release = () => {}
        const later = new Promise<void>((resolve) => {
            release = resolve
        })
        held = (url) => (url.includes('/tags') ? later : undefined)
        fake.failNext('tags', { status: 429, headers: { 'retry-after': '10' } })
        fake.failNext('branches', { status: 429, headers: { 'retry-after': '100' } })

        const short = list(owner, id, 'tags?repo=acme/shop')
        await list(owner, id, 'branches?repo=acme/shop')
        release()
        expect((await short).headers.get('retry-after')).toBe('10')

        now = new Date(START.getTime() + 50_000)
        const still = await list(owner, id, 'repos')
        expect([still.status, still.headers.get('retry-after')]).toEqual([429, '50'])
    })

    it('spends none of the connection’s reads on what was never sent, nor logs it', async () => {
        const owner = person({ [org]: 'owner' })
        const id = await connect(owner)

        for (let at = 0; at < 20; at++) {
            expect(await refusal(await list(owner, id, `branches?repo=typing-${at}`))).toMatchObject({
                status: 422,
                code: 'lookup.invalid'
            })
        }

        expect(asked()).toBe(0)
        expect(captured.text()).not.toContain('could not be read')
        expect((await list(owner, id, 'repos')).status).toBe(200)
    })

    it('names the lists a kind does offer when asked for another', async () => {
        const owner = person({ [org]: 'owner' })
        const id = await connect(owner)

        expect(await refusal(await list(owner, id, 'secrets?repo=acme/shop'))).toMatchObject({
            status: 404,
            code: 'lookup.unsupported',
            hint: 'They offer repos, workflows, branches, tags, workflow_inputs.',
            words: { id: 'lookup.unsupported.offers' }
        })

        const other = await call(owner, 'POST', '/connections', {
            kind: 'http',
            name: 'Deploys',
            config: { baseUrl: 'https://deploy.acme.example/api' },
            secrets: { API_TOKEN: 't', SIGNING_KEY: 's' }
        })
        const { id: http } = (await other.json()) as { id: string }

        expect(await refusal(await list(owner, http, 'repos'))).toMatchObject({
            status: 404,
            code: 'lookup.unsupported',
            hint: 'They offer no lists: type the value.',
            words: { id: 'lookup.unsupported.none', params: { kind: 'HTTP request' } }
        })
    })

    it('reads a connection’s lists from GitHub ten times a minute, and answers what it has kept', async () => {
        const owner = person({ [org]: 'owner' })
        const id = await connect(owner)
        const other = await connect(owner)

        for (let at = 0; at < 10; at++) {
            // Each a list of its own: none of these is a repository the App is on.
            expect((await list(owner, id, `tags?repo=acme/none-${at}`)).status).toBe(422)
        }

        const before = asked()
        const limited = await list(owner, id, 'repos')

        expect(limited.headers.get('retry-after')).toBe('60')
        expect(await refusal(limited)).toMatchObject({
            status: 429,
            code: 'lookup.limited',
            words: { id: 'lookup.limited.connection', params: { max: 10 } }
        })
        expect(asked()).toBe(before)
        expect((await list(owner, other, 'repos')).status).toBe(200)

        now = new Date(START.getTime() + 60_000)
        expect((await list(owner, id, 'repos')).status).toBe(200)
    })

    it('answers one person sixty times a minute', async () => {
        const owner = person({ [org]: 'owner' })
        const id = await connect(owner)

        const repos = () => list(owner, id, 'repos')

        // The first is read from GitHub; the ones after it are answered from what was kept.
        expect((await repos()).status).toBe(200)
        expect((await asIfSent(58, repos)).status).toBe(200)
        expect((await repos()).status).toBe(200)

        expect(await refusal(await list(owner, id, 'repos'))).toMatchObject({
            status: 429,
            code: 'lookup.limited',
            words: { id: 'lookup.limited.person', params: { max: 60 } }
        })
        expect((await list(person({ [org]: 'admin' }), id, 'repos')).status).toBe(200)
    })

    it('answers what holds the text asked for, a hundred at most', async () => {
        const branches = Array.from({ length: 150 }, (_, at) => `feature/${at}`).concat('Main')
        await start({ 'acme/shop': repo({ branches }) })
        const owner = person({ [org]: 'owner' })
        const id = await connect(owner)

        const all = (await (await list(owner, id, 'branches?repo=acme/shop')).json()) as List
        expect([all.items.length, all.incomplete]).toEqual([100, true])

        const some = await list(owner, id, 'branches?repo=acme/shop&q=MAI')
        expect(await some.json()).toEqual({ items: [{ value: 'Main', label: 'Main' }], incomplete: false })
    })

    it('lists the inputs a workflow declares, on the ref asked for or else the default branch', async () => {
        const inputs = (ref: string) =>
            `on:\n  workflow_dispatch:\n    inputs:\n      on_${ref}: { required: true }`
        const workflows = { 'deploy.yml': { content: inputs }, 'broken.yml': { content: 'on: [' } }
        await start({ 'acme/shop': repo({ branches: ['main', 'next'], workflows }) })
        const owner = person({ [org]: 'owner' })
        const id = await connect(owner)
        const of = (workflow: string, more = '') =>
            list(owner, id, `workflow_inputs?repo=acme/shop&workflow=${workflow}${more}`)

        expect(await (await of('deploy.yml')).json()).toEqual({
            items: [
                {
                    value: 'on_main',
                    label: 'on_main',
                    input: { type: 'text', required: true, mustSend: true }
                }
            ],
            incomplete: false
        })
        expect(await values(await of('deploy.yml', '&ref=next'))).toEqual(['on_next'])
        // An empty one names none.
        expect(await values(await of('deploy.yml', '&ref='))).toEqual(['on_main'])
        expect(await (await of('broken.yml')).json()).toEqual({
            items: [],
            incomplete: false,
            unusable: expect.stringContaining('broken.yml'),
            unusableWords: { id: 'github.file_not_yaml.default', params: { file: 'broken.yml' } }
        })
    })

    it('says that every input is named where only what is said of one is unclear, unless some are left out', async () => {
        const content = () =>
            'on:\n  workflow_dispatch:\n    inputs:\n      tag: { type: sometime }\n      note: {}'
        await start({ 'acme/shop': repo({ workflows: { 'deploy.yml': { content } } }) })
        const owner = person({ [org]: 'owner' })
        const id = await connect(owner)
        const of = async (more = '') =>
            (await list(owner, id, `workflow_inputs?repo=acme/shop&workflow=deploy.yml${more}`)).json()

        expect(await of()).toMatchObject({ incomplete: true, itemsWhole: true })
        const narrowed = (await of('&q=ta')) as List
        expect(narrowed.items.map((item) => item.value)).toEqual(['tag'])
        expect(narrowed).toMatchObject({ incomplete: true })
        expect(narrowed).not.toHaveProperty('itemsWhole')
    })

    it.each<[string, number, string, string]>([
        ['secrets?repo=acme/shop', 404, 'lookup.unsupported', 'lookup.unsupported.offers'],
        ['workflow_inputs?repo=acme/shop', 422, 'validation.failed', 'validation.failed.lookup_needed'],
        [
            `workflow_inputs?repo=acme/shop&workflow=a.yml&ref=${'x'.repeat(201)}`,
            422,
            'validation.failed',
            'validation.failed.lookup_param'
        ],
        [
            'workflow_inputs?repo=acme/shop&workflow=absent.yml',
            422,
            'lookup.not_found',
            'github.file_not_found.default'
        ],
        ['branches', 422, 'validation.failed', 'validation.failed.lookup_needed'],
        [
            `branches?repo=acme/${'x'.repeat(200)}`,
            422,
            'validation.failed',
            'validation.failed.lookup_needed'
        ],
        [`repos?q=${'x'.repeat(101)}`, 422, 'validation.failed', 'validation.failed.lookup_query'],
        ['branches?repo=acme', 422, 'lookup.invalid', 'executor.github.invalid_repo'],
        ['branches?repo=other/secret', 422, 'lookup.not_found', 'github.not_installed']
    ])('refuses %s', async (path, status, code, sentence) => {
        const owner = person({ [org]: 'owner' })
        const id = await connect(owner)

        const refused = await refusal(await list(owner, id, path))
        const { words } = refused
        const named = words && ('id' in words ? words : words.message?.[0])

        expect(refused).toMatchObject({ status, code })
        expect(named).toMatchObject({ id: sentence })
    })

    it('says what the App may not read, and that its key is refused', async () => {
        const owner = person({ [org]: 'owner' })
        const id = await connect(owner)
        fake.failNext('token', { status: 422, body: { message: 'words of GitHub' } })

        const forbidden = await refusal(await list(owner, id, 'branches?repo=acme/shop'))

        expect(forbidden).toMatchObject({ status: 422, code: 'lookup.forbidden' })
        expect(forbidden.detail).toBe('The GitHub App may not list the branches of acme/shop.')
        expect(forbidden.hint).toContain('Contents: Read-only')
        expect(JSON.stringify(forbidden)).not.toContain('words of GitHub')
        expect(forbidden.words).toMatchObject({
            message: [{ id: 'github.may_not_list' }],
            hint: [{ id: 'github.may_not_list' }]
        })

        fake.failNext('installations', { status: 401 })

        expect(await refusal(await list(owner, id, 'repos'))).toMatchObject({
            status: 422,
            code: 'lookup.auth_failed',
            detail: 'GitHub refused the App credentials.'
        })
    })

    it('logs a list it could not read without what it was of', async () => {
        const owner = person({ [org]: 'owner' })
        const id = await connect(owner)
        fake.failNext('branches', { status: 403, body: { message: 'words of GitHub' } })

        await list(owner, id, 'branches?repo=acme/shop&q=release')

        expect(captured.entries()).toContainEqual(
            expect.objectContaining({
                msg: 'A connection’s list could not be read',
                connectionId: id,
                resource: 'branches',
                code: 'permission_denied',
                providerStatus: 403
            })
        )
        expect(captured.text()).not.toMatch(/acme|words of GitHub|release|ghs_/)
    })
})
