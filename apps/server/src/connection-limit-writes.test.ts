// SPDX-License-Identifier: Apache-2.0
// Setting who may use a connection over HTTP, on SQLite: who may set it, who may loosen it, and who is told
// what of it.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { uuidv7Generator } from '@grantgate/core'
import { openSqlite, type Store } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fakeAuth, type Person, seatMember } from './auth.fixtures.ts'
import type { ConnectionEvent, ConnectionLimitEvent } from './connections.ts'
import { createDescribedApp as createApp } from './openapi.fixtures.ts'
import type { ProjectSecretEvent } from './project-secret-event.ts'
import { createSecretVault } from './secret-vault.ts'

const BASE = 'https://grant.test'
const now = new Date('2026-12-31T10:00:00Z')
const clock = { now: () => now }
const ids = uuidv7Generator(clock)
const vault = createSecretVault([Buffer.alloc(32, 7).toString('base64')])
const MINUTES = 60_000

interface View {
    id: string
    rowVersion: number
    projectIds?: string[] | null
    protectedOnly: boolean
}

describe('who may use a connection, over HTTP', () => {
    let dir: string
    let store: Store
    let app: ReturnType<typeof createApp>
    let people: Map<string, Person>
    let events: (ConnectionEvent | ConnectionLimitEvent | ProjectSecretEvent)[]
    let org: string
    let owner: Who

    type Who = { id: string; headers: Record<string, string> }

    const person = (role: string): Who => {
        const id = ids.next()

        people.set(id, { id, active: org, roles: { [org]: role } })
        seatMember(store, { id: ids.next(), userId: id, organizationId: org, role })
        return { id, headers: { cookie: `__Host-grant_session=${id}`, origin: BASE } }
    }

    /** The same person, signed in longer ago than a change that needs a passkey confirmation allows. */
    const stale = (who: Who) => {
        const found = people.get(who.id) as Person
        found.signedInAt = new Date(now.getTime() - 6 * MINUTES)
        return who
    }

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'grant-limits-'))
        store = openSqlite(join(dir, 'grant.db'))
        people = new Map()
        events = []
        org = ids.next()
        owner = person('owner')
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
                connections: { store, vault, clock, ids, onEvent: (event) => events.push(event) }
            }
        })
    })

    afterEach(async () => {
        await store.close()
        rmSync(dir, { recursive: true, force: true })
    })

    const call = (who: Who, method: string, path: string, body?: unknown) =>
        app.request(`${BASE}/api/v1/connections${path}`, {
            method,
            headers: { ...who.headers, 'content-type': 'application/json' },
            ...(body !== undefined && { body: JSON.stringify(body) })
        })

    const create = (who: Who, more: object = {}) =>
        call(who, 'POST', '', {
            kind: 'http',
            name: `Target ${ids.next()}`,
            config: { baseUrl: 'https://api.example.com' },
            ...more
        })

    const created = async (more: object = {}) => {
        const response = await create(owner, more)

        expect(response.status).toBe(201)
        return (await response.json()) as View
    }

    const stored = async (id: string) => {
        const row = await store.getConnection({ orgId: org }, id)

        return row && { projectIds: row.projectIds, protectedOnly: row.protectedOnly, v: row.rowVersion }
    }

    const patch = async (who: Who, id: string, body: object) =>
        call(who, 'PATCH', `/${id}`, { rowVersion: (await stored(id))?.v, ...body })

    const codeOf = async (response: Response) => ((await response.json()) as { code: string }).code

    const project = async (slug: string, organization = org) => {
        const id = ids.next()

        await store.createProject({ id, orgId: organization, slug, name: slug, now })
        return id
    }

    it('records a change that was saved, though the connection is deleted right after', async () => {
        const { id } = await created({ protectedOnly: true })
        const write = store.updateConnection
        events.length = 0
        store.updateConnection = async (scope, update) => {
            const result = await write(scope, update)
            await store.deleteConnection(scope, id)
            return result
        }

        expect((await patch(owner, id, { protectedOnly: false })).status).toBe(404)
        expect(events).toMatchObject([
            { type: 'connection.limited', protectedOnly: { before: true, after: false } }
        ])
    })

    it('creates one with limits, kept once each in small letters, and records them', async () => {
        const web = await project('web')
        const view = await created({ projectIds: [web.toUpperCase(), web], protectedOnly: true })

        expect(view).toMatchObject({ projectIds: [web], protectedOnly: true })
        expect(events.map((event) => event.type)).toEqual(['connection.created', 'connection.limited'])
        expect(events[1]).toMatchObject({
            connectionId: view.id,
            actor: `user:${owner.id}`,
            projects: { before: null, after: [{ id: web, slug: 'web' }] },
            protectedOnly: { before: false, after: true }
        })

        // Without any, nothing is recorded of limits.
        events = []
        expect(await created()).toMatchObject({ projectIds: null, protectedOnly: false })
        expect(events.map((event) => event.type)).toEqual(['connection.created'])
    })

    it('tells who manages connections the projects listed, and other members only what a picker needs', async () => {
        const web = await project('web')
        const { id } = await created({ projectIds: [web], protectedOnly: true })

        for (const who of [owner, person('admin')]) {
            expect(await (await call(who, 'GET', `/${id}`)).json()).toMatchObject({ projectIds: [web] })
        }
        const member = person('member')

        for (const path of ['', `/${id}`, '?project=web']) {
            const text = await (await call(member, 'GET', path)).text()

            expect(text).not.toContain('projectIds')
            expect(text).not.toContain(web)
            expect(text).toContain('"protectedOnly":true')
        }
    })

    it('refuses a list that names what is no project of the organization, naming it', async () => {
        const theirs = await project('theirs', ids.next())
        const nothing = ids.next()
        const web = await project('web')
        const { id } = await created({ projectIds: [web] })

        for (const response of [
            await create(owner, { projectIds: [web, theirs, nothing] }),
            await patch(owner, id, { projectIds: [web, theirs, nothing] })
        ]) {
            expect(response.status).toBe(422)
            expect(await response.json()).toMatchObject({
                errors: [
                    {
                        pointer: '/projectIds/1',
                        code: 'unknown_project',
                        message: expect.stringContaining(theirs)
                    },
                    { pointer: '/projectIds/2', message: expect.stringContaining(nothing) }
                ]
            })
        }
        expect(await stored(id)).toMatchObject({ projectIds: [web], v: 1 })
        expect(await store.listConnections({ orgId: org })).toHaveLength(1)

        for (const projectIds of [['web'], Array.from({ length: 1001 }, () => web), 'all']) {
            expect((await patch(owner, id, { projectIds })).status).toBe(422)
        }
    })

    it('takes an archived project in a list, and none as a list that allows nothing', async () => {
        const web = await project('web')
        const old = await project('old')
        await store.setProjectArchived(org, old, true, now)
        const { id } = await created({ projectIds: [web, old] })

        expect((await patch(owner, id, { projectIds: [old] })).status).toBe(200)
        expect((await patch(owner, id, { projectIds: [] })).status).toBe(200)
        expect(await stored(id)).toMatchObject({ projectIds: [] })
    })

    it('changes nothing, and asks nothing, for the limits it has already', async () => {
        const web = await project('web')
        const api = await project('api')
        const { id } = await created({ projectIds: [web, api], protectedOnly: true })
        events = []

        const response = await patch(stale(owner), id, {
            projectIds: [api.toUpperCase(), web, web],
            protectedOnly: true
        })

        expect(response.status).toBe(200)
        expect(await stored(id)).toMatchObject({ v: 1 })
        expect(events).toEqual([])
    })

    it.each<[string, (web: string, api: string) => object]>([
        ['every project in place of a list', () => ({ projectIds: null })],
        ['a project more', (web, api) => ({ projectIds: [web, api] })],
        ['another project in place of one', (_, api) => ({ projectIds: [api] })],
        ['protected only turned off', () => ({ protectedOnly: false })]
    ])('asks for a passkey confirmation for %s', async (_, change) => {
        const web = await project('web')
        const api = await project('api')
        const { id } = await created({ projectIds: [web], protectedOnly: true })
        events = []
        const who = stale(owner)

        const refused = await patch(who, id, change(web, api))

        expect(refused.status).toBe(403)
        expect(await refused.json()).toMatchObject({
            code: 'auth.step_up_required',
            words: { id: 'auth.step_up_required.limits' }
        })
        const found = people.get(who.id) as Person
        found.lacks = 'passkey'
        expect(await codeOf(await patch(who, id, change(web, api)))).toBe('auth.passkey_required')
        expect(await stored(id)).toMatchObject({ projectIds: [web], protectedOnly: true, v: 1 })
        expect(events).toEqual([])

        // Confirmed just now, it is saved.
        delete found.signedInAt
        expect((await patch(who, id, change(web, api))).status).toBe(200)
        expect(events.map((event) => event.type)).toEqual(['connection.limited'])
    })

    it('asks no confirmation to tighten, nor to create with limits', async () => {
        const web = await project('web')
        const who = stale(owner)
        const { id } = (await (await create(who, { projectIds: [web] })).json()) as View
        const open = await created()

        // From every project to a list, and protected only turned on.
        expect((await patch(who, open.id, { projectIds: [web], protectedOnly: true })).status).toBe(200)
        expect(await stored(open.id)).toMatchObject({ projectIds: [web], protectedOnly: true })
        expect((await patch(who, id, { projectIds: [] })).status).toBe(200)
    })

    it('lets no one but who manages connections set them, and no token reaches the route', async () => {
        const { id } = await created()
        const bearer = { id: '', headers: { authorization: 'Bearer grant_ci_0123456789', origin: BASE } }

        for (const [who, status] of [
            [person('member'), 403],
            [bearer, 401]
        ] as const) {
            expect((await create(who, { projectIds: [] })).status).toBe(status)
            expect((await patch(who, id, { projectIds: [] })).status).toBe(status)
        }
        expect(await stored(id)).toMatchObject({ projectIds: null, v: 1 })
    })

    it('refuses limits made from an older read', async () => {
        const web = await project('web')
        const { id } = await created({ projectIds: [web] })
        expect((await patch(owner, id, { projectIds: [] })).status).toBe(200)

        const late = await call(owner, 'PATCH', `/${id}`, { rowVersion: 1, projectIds: null })

        expect(late.status).toBe(409)
        expect(await codeOf(late)).toBe('connection.changed')
        expect(await stored(id)).toMatchObject({ projectIds: [] })
    })

    it('asks of a new address and of limits each by its own rule', async () => {
        const web = await project('web')
        const { id } = await created({ projectIds: [web] })
        await store.writeProjectSecret(
            { orgId: org },
            {
                projectId: web,
                connectionId: id,
                connectionRowVersion: 1,
                secret: {
                    id: ids.next(),
                    name: 'TOKEN',
                    version: 1,
                    ciphertext: 'v1.nonce.value',
                    wrappedDek: 'v1.nonce.dek',
                    kekId: 'a1b2c3d4e5f60718',
                    fingerprint: '0a1b2c3d'
                },
                by: owner.id,
                now
            }
        )
        const config = { baseUrl: 'https://moved.example.com' }
        events = []

        // Tighter limits need no passkey and say nothing of the values the new address removes.
        expect(await codeOf(await patch(owner, id, { config, projectIds: [] }))).toBe(
            'connection.project_secrets'
        )
        // Looser ones need the passkey, whatever was confirmed of the address.
        const looser = { config, projectIds: null, confirmRemovedProjectSecrets: 1 }
        expect(await codeOf(await patch(stale(owner), id, looser))).toBe('auth.step_up_required')
        expect(await stored(id)).toMatchObject({ projectIds: [web], v: 1 })
        expect(events).toEqual([])

        const both = { config, projectIds: [], confirmRemovedProjectSecrets: 1 }
        expect((await patch(owner, id, both)).status).toBe(200)
        expect(events.map((event) => event.type).sort()).toEqual([
            'connection.limited',
            'connection.updated',
            'secret.deleted'
        ])
    })
})
