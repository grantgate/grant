// SPDX-License-Identifier: Apache-2.0
// Project roles over HTTP (.plan/12 §12.1–§12.4, §14.4): who may give and take them, what they allow in the
// project's routes, and when they end. The real SQLite store, with Better Auth replaced by a fake.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCHEMA_VERSION } from '@grantgate/config-model'
import { uuidv7Generator } from '@grantgate/core'
import { openSqlite, type Store } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fakeAuth, type Person } from './auth.fixtures.ts'
import { createDescribedApp as createApp } from './openapi.fixtures.ts'
import type { ProjectAccessEvent } from './project-access.ts'

const BASE = 'https://grant.test'
let now = new Date('2026-12-12T10:00:00Z')
const clock = { now: () => now }
const ids = uuidv7Generator(clock)
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

const document = {
    schemaVersion: SCHEMA_VERSION,
    project: { slug: 'web', name: 'Web' },
    environments: [{ id: 'staging', name: 'Staging' }],
    releaseTypes: [
        {
            id: 'web',
            name: 'Web',
            detection: { sources: [{ kind: 'api' }] },
            matching: { tagPattern: { value: 'v*' } }
        }
    ]
}

type Who = { id: string; headers: Record<string, string> }

describe('project roles over HTTP', () => {
    let dir: string
    let store: Store
    let app: ReturnType<typeof createApp>
    let people: Map<string, Person>
    let events: ProjectAccessEvent[]
    const org = ids.next()
    const other = ids.next()

    const person = (role: string, orgId = org): Who => {
        const id = ids.next()

        people.set(id, { id, active: orgId, roles: { [orgId]: role } })
        return { id, headers: { cookie: `__Host-grant_session=${id}`, origin: BASE } }
    }

    beforeEach(() => {
        now = new Date('2026-12-12T10:00:00Z')
        dir = mkdtempSync(join(tmpdir(), 'grant-access-'))
        store = openSqlite(join(dir, 'grant.db'))
        people = new Map()
        events = []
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
                projects: { store, clock, ids, onAccessEvent: (event) => events.push(event) }
            }
        })
    })

    afterEach(async () => {
        await store.close()
        rmSync(dir, { recursive: true, force: true })
    })

    const call = (who: Who, method: string, path: string, body?: unknown) =>
        app.request(`${BASE}/api/v1/projects${path}`, {
            method,
            headers: { ...who.headers, 'content-type': 'application/json' },
            ...(body !== undefined && { body: JSON.stringify(body) })
        })

    const create = async (who: Who, slug = 'web') =>
        expect((await call(who, 'POST', '', { slug, name: 'Web' })).status).toBe(201)
    const grant = (who: Who, userId: string, body: unknown) => call(who, 'PUT', `/web/access/${userId}`, body)
    const writeDraft = (who: Who) => call(who, 'PUT', '/web/config/draft', { document, baseRevisionId: null })
    const exportOf = (who: Who) => call(who, 'POST', '/web/export', {})
    const mine = async (who: Who) => (await call(who, 'GET', '/web/me')).json()

    it('makes a member who creates a project its project_admin, and an owner nothing more than they are', async () => {
        const member = person('member')
        await create(member)

        expect(await mine(member)).toMatchObject({
            roles: ['project_admin'],
            permissions: expect.arrayContaining([
                'project.configure',
                'project.publish',
                'project.access.manage'
            ])
        })
        expect((await writeDraft(member)).status).toBe(201)
        expect(await (await call(member, 'GET', '/web/access')).json()).toEqual({
            items: [
                {
                    userId: member.id,
                    roles: ['project_admin'],
                    expiresAt: null,
                    grantedBy: member.id,
                    grantedAt: now.toISOString()
                }
            ]
        })

        const owner = person('owner')
        await create(owner, 'api')
        expect(await (await call(owner, 'GET', '/api/access')).json()).toEqual({ items: [] })
        expect(await (await call(owner, 'GET', '/api/me')).json()).toMatchObject({ roles: [] })
    })

    it('lets a member change configuration only once a project role allows it', async () => {
        const admin = person('admin')
        const member = person('member')
        await create(admin)

        // What the organization lets every member do, and nothing in the project.
        expect(await mine(member)).toEqual({
            projectId: expect.any(String),
            roles: [],
            permissions: ['project.create']
        })

        const refused = await writeDraft(member)
        expect(refused.status).toBe(403)
        expect(await refused.json()).toMatchObject({
            code: 'auth.forbidden',
            permission: 'project.configure',
            detail: expect.stringContaining('Ask a project admin for the builder role.')
        })
        expect((await exportOf(member)).status).toBe(403)

        // A deployer still cannot change configuration.
        expect((await grant(admin, member.id, { roles: ['deployer'] })).status).toBe(200)
        expect((await writeDraft(member)).status).toBe(403)

        const granted = await grant(admin, member.id, { roles: ['deployer', 'builder'] })
        expect(granted.status).toBe(200)
        expect(await granted.json()).toEqual({
            userId: member.id,
            roles: ['builder', 'deployer'],
            permissions: expect.arrayContaining(['project.configure', 'action.run']),
            expiresAt: null,
            grantedBy: admin.id,
            grantedAt: now.toISOString()
        })
        expect((await writeDraft(member)).status).toBe(201)
        // Past the permission check: there is nothing published to export yet.
        expect(await (await exportOf(member)).json()).toMatchObject({ code: 'project.not_published' })
        expect(events.map((event) => [event.userId, event.roles, event.actor])).toEqual([
            [member.id, ['deployer'], `user:${admin.id}`],
            [member.id, ['builder', 'deployer'], `user:${admin.id}`]
        ])
    })

    it('ends roles given for a while when their time is up', async () => {
        const admin = person('admin')
        const member = person('member')
        await create(admin)

        const until = new Date(now.getTime() + HOUR).toISOString()
        const granted = await grant(admin, member.id, { roles: ['builder'], expiresAt: until })
        expect(await granted.json()).toMatchObject({ expiresAt: until })
        expect((await writeDraft(member)).status).toBe(201)

        now = new Date(now.getTime() + HOUR)
        expect(await mine(member)).toMatchObject({ roles: [], permissions: ['project.create'] })
        expect((await call(member, 'GET', '/web/config/draft')).status).toBe(403)
        expect((await writeDraft(member)).status).toBe(403)
        expect(await (await call(admin, 'GET', '/web/access')).json()).toEqual({ items: [] })
    })

    it('refuses roles it cannot give, and says what to send instead', async () => {
        const admin = person('admin')
        const member = person('member')
        const outsider = person('member', other)
        await create(admin)

        for (const [body, pointer] of [
            [{ roles: [] }, '/roles'],
            [{ roles: ['owner'] }, '/roles/0'],
            [{ roles: ['viewer', 'viewer'] }, '/roles'],
            [{ roles: ['viewer'], note: 'x' }, ''],
            [{ roles: ['viewer'], expiresAt: 'tomorrow' }, '/expiresAt']
        ] as const) {
            const refused = await grant(admin, member.id, body)

            expect(refused.status, JSON.stringify(body)).toBe(422)
            expect(await refused.json()).toMatchObject({
                code: 'validation.failed',
                errors: expect.arrayContaining([expect.objectContaining({ pointer })])
            })
        }

        for (const expiresAt of [now, new Date(now.getTime() + 30 * DAY + 1000)]) {
            const refused = await grant(admin, member.id, {
                roles: ['approver'],
                expiresAt: expiresAt.toISOString()
            })

            expect(refused.status).toBe(422)
            expect(await refused.json()).toMatchObject({
                title: 'Invalid end',
                errors: [{ pointer: '/expiresAt' }]
            })
        }

        expect(
            (
                await grant(admin, member.id, {
                    roles: ['approver'],
                    expiresAt: new Date(now.getTime() + 30 * DAY).toISOString()
                })
            ).status
        ).toBe(200)

        for (const userId of [outsider.id, 'nobody']) {
            const refused = await grant(admin, userId, { roles: ['viewer'] })

            expect(refused.status).toBe(422)
            expect(await refused.json()).toMatchObject({
                code: 'access.not_a_member',
                hint: 'Invite them to the organization first.'
            })
        }

        expect(events).toHaveLength(1)
        expect(await (await call(admin, 'GET', '/web/access')).json()).toMatchObject({
            items: [{ userId: member.id, roles: ['approver'] }]
        })
    })

    it('lets only project admins and the organization’s owners and admins see and change who holds roles', async () => {
        const owner = person('owner')
        const builder = person('member')
        const lead = person('member')
        const member = person('member')
        await create(owner)
        await grant(owner, builder.id, { roles: ['builder'] })
        await grant(owner, lead.id, { roles: ['project_admin'] })

        for (const [method, path, body] of [
            ['GET', '/web/access', undefined],
            ['PUT', `/web/access/${member.id}`, { roles: ['viewer'] }],
            ['DELETE', `/web/access/${lead.id}`, undefined]
        ] as const) {
            const refused = await call(builder, method, path, body)

            expect(refused.status, `${method} ${path}`).toBe(403)
            expect(await refused.json()).toMatchObject({ permission: 'project.access.manage' })
        }

        expect((await grant(lead, member.id, { roles: ['deployer'] })).status).toBe(200)
        expect(await mine(member)).toMatchObject({ roles: ['deployer'] })

        // Another organization's project is not there at all.
        const stranger = person('owner', other)
        expect((await call(stranger, 'GET', '/web/access')).status).toBe(404)
        expect((await call(stranger, 'GET', '/web/me')).status).toBe(404)
        expect((await call(person('member'), 'GET', '/nope/me')).status).toBe(404)
    })

    it('takes every role back at once, and says so when there was none to take', async () => {
        const admin = person('admin')
        const member = person('member')
        await create(admin)
        await grant(admin, member.id, { roles: ['builder', 'approver'] })

        expect((await call(admin, 'DELETE', `/web/access/${member.id}`)).status).toBe(204)
        expect(await mine(member)).toMatchObject({ roles: [] })
        expect((await writeDraft(member)).status).toBe(403)
        expect(events.at(-1)).toEqual({
            type: 'project.role.changed',
            orgId: org,
            projectId: expect.any(String),
            userId: member.id,
            roles: [],
            expiresAt: null,
            actor: `user:${admin.id}`
        })

        const again = await call(admin, 'DELETE', `/web/access/${member.id}`)
        expect(again.status).toBe(404)
        expect(await again.json()).toMatchObject({ title: 'No roles to take back' })
        expect(events).toHaveLength(2)
    })

    it('refuses anyone who is not signed in', async () => {
        const admin = person('admin')
        await create(admin)
        const nobody = { id: 'x', headers: { origin: BASE } }

        expect((await call(nobody, 'GET', '/web/me')).status).toBe(401)
        expect((await call(nobody, 'GET', '/web/access')).status).toBe(401)
    })
})
