// SPDX-License-Identifier: Apache-2.0
// Project roles over HTTP (.plan/12 §12.1–§12.4, §14.4): who may give and take them, what they allow in the
// project's routes, and when they end. The real SQLite store, with Better Auth replaced by a fake.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCHEMA_VERSION } from '@grantgate/config-model'
import { uuidv7Generator } from '@grantgate/core'
import { openSqlite, type Store } from '@grantgate/db'
import { untold } from '@grantgate/words/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fakeAuth, heldBack, type Person, seatMember } from './auth.fixtures.ts'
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
    let peopleCalls: string[][]
    let byEmailCalls: string[]
    let peopleFail: boolean
    let meanwhile: (() => Promise<void>) | undefined
    const memberRows = new Map<string, string>()
    const org = ids.next()
    const other = ids.next()

    const person = (role: string, orgId = org): Who => {
        const id = ids.next()

        people.set(id, { id, active: orgId, roles: { [orgId]: role } })
        const memberId = ids.next()
        memberRows.set(id, memberId)
        seatMember(store, { id: memberId, userId: id, organizationId: orgId, role })
        return { id, headers: { cookie: `__Host-grant_session=${id}`, origin: BASE } }
    }

    beforeEach(() => {
        now = new Date('2026-12-12T10:00:00Z')
        dir = mkdtempSync(join(tmpdir(), 'grant-access-'))
        store = openSqlite(join(dir, 'grant.db'))
        people = new Map()
        events = []
        peopleCalls = []
        byEmailCalls = []
        peopleFail = false
        meanwhile = undefined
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
                projects: {
                    // What a test sets `meanwhile` to happens once, between a request's checks and its write.
                    store: {
                        ...store,
                        async projectRolesOf(scope, projectId, userId, at) {
                            // As PostgreSQL, which takes no NUL in a text.
                            if (userId.includes('\0')) throw new Error('invalid byte sequence')
                            return store.projectRolesOf(scope, projectId, userId, at)
                        },
                        async setProjectRoles(scope, write) {
                            const first = meanwhile
                            meanwhile = undefined
                            await first?.()
                            return store.setProjectRoles(scope, write)
                        },
                        async listProjectAccessPeople(ids) {
                            peopleCalls.push([...ids])
                            if (peopleFail) throw new Error('the database went away')
                            return store.listProjectAccessPeople(ids)
                        },
                        async memberByEmail(scope, email) {
                            byEmailCalls.push(email)
                            return store.memberByEmail(scope, email)
                        }
                    },
                    clock,
                    ids,
                    onAccessEvent: (event) => events.push(event)
                }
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
    /** The id of what a refusal says, whose parameters tell nothing its English does not. */
    const named = async (response: Response) => {
        const said = (await response.clone().json()) as Parameters<typeof untold>[0] & {
            words?: { id: string }
        }
        expect(untold(said)).toEqual([])

        return said.words?.id
    }
    const writeDraft = (who: Who) => call(who, 'PUT', '/web/config/draft', { document, baseRevisionId: null })
    const exportOf = (who: Who) => call(who, 'POST', '/web/export', {})
    const mine = async (who: Who) => (await call(who, 'GET', '/web/me')).json()
    /** An account gone: its member row goes with it, while roles it held or granted stay. */
    const removeAccount = (id: string) =>
        (
            store.authDatabase.db as {
                $client: { prepare(statement: string): { run(...values: unknown[]): void } }
            }
        ).$client
            .prepare('DELETE FROM auth_user WHERE id = ?')
            .run(id)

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
                    name: 'member',
                    email: `${member.id}@acme.test`,
                    roles: ['project_admin'],
                    expiresAt: null,
                    grantedBy: member.id,
                    grantedByName: 'member',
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
            name: 'member',
            email: `${member.id}@acme.test`,
            roles: ['builder', 'deployer'],
            permissions: expect.arrayContaining(['project.configure', 'action.run']),
            expiresAt: null,
            grantedBy: admin.id,
            grantedByName: 'admin',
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

    it('makes a project admin, or one for longer, only with a passkey confirmation', async () => {
        const owner = person('owner')
        const member = person('member')
        const caller = people.get(owner.id) as Person
        const confirmed = (at: Date | null) => {
            caller.passkeyAt = at
        }
        const inAnHour = new Date(now.getTime() + HOUR).toISOString()
        const asAdmin = (expiresAt: string | null = null) =>
            grant(owner, member.id, { roles: ['project_admin', 'builder'], expiresAt })
        const codeOf = async (response: Response) => [
            response.status,
            ((await response.json()) as { code?: string }).code
        ]
        const needsProof = [403, 'auth.step_up_required']
        await create(owner)
        // A sign-in with a provider, and one with a passkey too long ago.
        for (const at of [null, new Date(now.getTime() - 6 * 60_000)]) {
            confirmed(at)
            expect(await named(await asAdmin())).toBe('auth.step_up_required.admin')
            expect(await codeOf(await asAdmin())).toEqual(needsProof)
        }
        caller.lacks = 'passkey'
        expect(await named(await asAdmin())).toBe('auth.passkey_required.admin')
        expect(await codeOf(await asAdmin())).toEqual([403, 'auth.passkey_required'])
        caller.lacks = { unavailable: 'no address is set' }
        expect(await named(await asAdmin())).toBe('auth.passkey_unavailable.admin')
        expect(await codeOf(await asAdmin())).toEqual([403, 'auth.passkey_unavailable'])
        caller.lacks = undefined
        expect(await mine(member)).toMatchObject({ roles: [] })
        expect(events).toEqual([])

        // What gives less takes none.
        expect((await grant(owner, member.id, { roles: ['builder', 'approver'] })).status).toBe(200)

        confirmed(now)
        expect((await asAdmin(inAnHour)).status).toBe(200)

        // Held until the same time or an earlier one: nothing more. Held longer: a proof again.
        confirmed(null)
        expect((await asAdmin(inAnHour)).status).toBe(200)
        const sooner = new Date(now.getTime() + HOUR / 2).toISOString()
        expect((await asAdmin(sooner)).status).toBe(200)
        expect(await codeOf(await asAdmin(inAnHour))).toEqual(needsProof)
        expect(await codeOf(await asAdmin())).toEqual(needsProof)
        expect(await mine(member)).toMatchObject({ roles: ['builder', 'project_admin'] })
        // Taking it away needs none either.
        expect((await grant(owner, member.id, { roles: ['deployer'] })).status).toBe(200)
        expect((await call(owner, 'DELETE', `/web/access/${member.id}`)).status).toBe(204)
    })

    /** A grant whose body is held back, `meanwhile` happening before it arrives. */
    async function slowGrant(who: Who, userId: string, body: object, meanwhile: () => void) {
        const response = await app.request(`${BASE}/api/v1/projects/web/access/${userId}`, {
            method: 'PUT',
            // With its length declared, as clients send one, the body is not read until the handler asks.
            headers: {
                ...who.headers,
                'content-type': 'application/json',
                'content-length': String(JSON.stringify(body).length)
            },
            body: heldBack(body, meanwhile),
            duplex: 'half'
        } as RequestInit)

        return [response.status, ((await response.json()) as { code?: string }).code]
    }

    it.each([
        ['their role lowered', (caller: Person) => (caller.roles[org] = 'member'), 'auth.forbidden'],
        ['their proof withdrawn', (caller: Person) => (caller.passkeyAt = null), 'auth.step_up_required']
    ])('judges the caller as they are once the body is in: %s', async (_, change, code) => {
        const owner = person('owner')
        const member = person('member')
        await create(owner)
        const caller = people.get(owner.id) as Person

        const answered = await slowGrant(owner, member.id, { roles: ['project_admin'] }, () => change(caller))

        expect(answered).toEqual([403, code])
        expect(await mine(member)).toMatchObject({ roles: [] })
        expect(events).toEqual([])
    })

    it('writes nothing where the admin role that let a request through has gone meanwhile', async () => {
        const owner = person('owner')
        const member = person('member')
        await create(owner)
        expect((await grant(owner, member.id, { roles: ['project_admin'] })).status).toBe(200)
        ;(people.get(owner.id) as Person).passkeyAt = null
        // An owner takes the role back after this request judged it, before it writes.
        meanwhile = async () => {
            await call(owner, 'DELETE', `/web/access/${member.id}`)
        }

        const late = await grant(owner, member.id, { roles: ['project_admin', 'builder'] })

        expect(await named(late)).toBe('access.changed.meanwhile')
        expect([late.status, ((await late.json()) as { code: string }).code]).toEqual([409, 'access.changed'])
        expect(await mine(member)).toMatchObject({ roles: [] })
    })

    it('gives roles to someone thought to hold none only while that is so', async () => {
        const owner = person('owner')
        const member = person('member')
        await create(owner)
        const add = (roles: string[]) => grant(owner, member.id, { roles, onlyNew: true })
        // Another admin gives them roles after this request was judged, before it writes.
        meanwhile = async () => {
            await grant(owner, member.id, { roles: ['deployer'] })
        }

        const late = await add(['viewer'])

        expect(late.status).toBe(409)
        expect(await named(late)).toBe('access.changed.only_new')
        expect(await late.json()).toMatchObject({
            code: 'access.changed',
            detail: `User ${member.id} holds roles in project web already, so nothing was written. Look at them, then send the request without onlyNew to replace them.`
        })
        expect(await mine(member)).toMatchObject({ roles: ['deployer'] })
        expect(events).toHaveLength(1)
        // Or before it was sent at all; left out, the roles replace what is held, as before.
        expect((await add(['viewer'])).status).toBe(409)
        expect((await grant(owner, member.id, { roles: ['viewer'], onlyNew: false })).status).toBe(200)
        expect((await grant(owner, member.id, { roles: ['approver'] })).status).toBe(200)
        expect((await call(owner, 'DELETE', `/web/access/${member.id}`)).status).toBe(204)
        expect((await add(['viewer', 'builder'])).status).toBe(200)
        expect(await mine(member)).toMatchObject({ roles: ['builder', 'viewer'] })
        expect((await grant(owner, member.id, { roles: ['viewer'], onlyNew: 'yes' })).status).toBe(422)
    })

    it('gives nothing to a person removed while the request ran, and says why', async () => {
        const owner = person('owner')
        const member = person('member')
        await create(owner)
        meanwhile = async () => {
            await store.authDatabase
                .memberWrites(store.authDatabase.db)
                .remove(memberRows.get(member.id) ?? '', now)
            ;(people.get(member.id) as Person).roles = {}
        }

        const late = await grant(owner, member.id, { roles: ['deployer'] })

        expect([late.status, ((await late.json()) as { code: string }).code]).toEqual([
            422,
            'access.not_a_member'
        ])
        const listed = (await (await call(owner, 'GET', '/web/access')).json()) as { items: object[] }
        expect(listed.items).not.toContainEqual(expect.objectContaining({ userId: member.id }))
    })

    it('makes no project for a member removed while their request ran', async () => {
        const member = person('member')
        // Gone from the database after the request was checked: the fake auth still knows them.
        await store.authDatabase
            .memberWrites(store.authDatabase.db)
            .remove(memberRows.get(member.id) ?? '', now)

        const late = await call(member, 'POST', '', { slug: 'web', name: 'Web' })

        expect([late.status, ((await late.json()) as { code: string }).code]).toEqual([
            403,
            'auth.no_organization'
        ])
        expect(await store.findProject(org, 'web')).toBeUndefined()
    })

    it('takes away a row stored with capitals as it is listed, and leaves the person’s own', async () => {
        const owner = person('owner')
        const member = person('member')
        await create(owner)
        const capitals = member.id.toUpperCase()
        expect((await grant(owner, member.id, { roles: ['viewer'] })).status).toBe(200)
        // As an earlier version wrote it for a request that typed the id so.
        await store.setProjectRoles(
            { orgId: org },
            {
                projectId: (await store.findProject(org, 'web'))?.id as string,
                userId: capitals,
                roles: ['builder'],
                expiresAt: null,
                ids: [ids.next()],
                by: owner.id,
                now: clock.now()
            }
        )

        expect((await call(owner, 'DELETE', `/web/access/${capitals}`)).status).toBe(204)

        expect(await mine(member)).toMatchObject({ roles: ['viewer'] })
        const listed = (await (await call(owner, 'GET', '/web/access')).json()) as { items: object[] }
        expect(listed.items).not.toContainEqual(expect.objectContaining({ userId: capitals }))
    })

    it('takes an id typed in capitals as the same person', async () => {
        const owner = person('owner')
        const member = person('member')
        await create(owner)
        expect((await grant(owner, member.id, { roles: ['project_admin'] })).status).toBe(200)

        const lowered = await grant(owner, member.id.toUpperCase(), { roles: ['viewer'] })

        expect([lowered.status, ((await lowered.json()) as { userId: string }).userId]).toEqual([
            200,
            member.id
        ])
        expect(await mine(member)).toMatchObject({ roles: ['viewer'] })
        expect((await call(owner, 'DELETE', `/web/access/${member.id.toUpperCase()}`)).status).toBe(204)
        expect(await mine(member)).toMatchObject({ roles: [] })
    })

    it('records the roles a write replaced, and nothing for a write that changes nothing', async () => {
        const owner = person('owner')
        const member = person('member')
        await create(owner)

        expect((await grant(owner, member.id, { roles: ['deployer'] })).status).toBe(200)
        expect(events.at(-1)).toMatchObject({ userId: member.id, before: [], roles: ['deployer'] })

        // Written again with what it already holds: nothing changed, so nothing is recorded.
        expect((await grant(owner, member.id, { roles: ['deployer'] })).status).toBe(200)
        expect(events).toHaveLength(1)

        // Replacing the roles names what was replaced.
        expect((await grant(owner, member.id, { roles: ['approver'] })).status).toBe(200)
        expect(events.at(-1)).toMatchObject({ before: ['deployer'], roles: ['approver'] })

        // A different end alone is a change too.
        const later = new Date(now.getTime() + DAY).toISOString()
        expect((await grant(owner, member.id, { roles: ['approver'], expiresAt: later })).status).toBe(200)
        expect(events.at(-1)).toMatchObject({ before: ['approver'], roles: ['approver'], expiresAt: later })
    })

    it('refuses a user id no database can hold without reading roles for it', async () => {
        const owner = person('owner')
        await create(owner)

        const granted = await grant(owner, 'a%00b', { roles: ['viewer'] })
        expect(granted.status).toBe(422)
        expect(await granted.json()).toMatchObject({ code: 'access.not_a_member' })

        const taken = await call(owner, 'DELETE', '/web/access/a%00b')
        expect(taken.status).toBe(404)
        expect(await taken.json()).toMatchObject({ code: 'not_found', title: 'No roles to take back' })
        expect(events).toEqual([])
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
            expect(await named(refused)).toBe('validation.failed.access_roles')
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
            expect(await named(refused)).toBe('validation.failed.access_end')
            expect(await refused.json()).toMatchObject({
                title: 'Invalid end',
                errors: [{ pointer: '/expiresAt', words: { id: 'validation.access_end_range' } }]
            })
        }
        const huge = await grant(admin, member.id, { roles: ['viewer'], note: 'a'.repeat(5_000) })
        expect(await named(huge)).toBe('request.too_large.access')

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
            expect(await named(refused)).toBe('access.not_a_member.grant')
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
            expect(await named(refused)).toBe('auth.forbidden.access')
            expect(await refused.json()).toMatchObject({ permission: 'project.access.manage' })
        }

        expect((await grant(lead, member.id, { roles: ['deployer'] })).status).toBe(200)
        expect(await mine(member)).toMatchObject({ roles: ['deployer'] })

        // Another organization's project is not there at all.
        const stranger = person('owner', other)
        expect((await call(stranger, 'GET', '/web/access')).status).toBe(404)
        expect((await call(stranger, 'GET', '/web/me')).status).toBe(404)
        expect((await call(person('member'), 'GET', '/nope/me')).status).toBe(404)
        expect(await named(await call(person('member'), 'GET', '/nope/me'))).toBe('not_found.config_project')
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
            before: ['approver', 'builder'],
            roles: [],
            expiresAt: null,
            actor: `user:${admin.id}`,
            ip: null,
            userAgent: null
        })

        const again = await call(admin, 'DELETE', `/web/access/${member.id}`)
        expect(again.status).toBe(404)
        expect(await named(again)).toBe('not_found.roles')
        expect(await again.json()).toMatchObject({ title: 'No roles to take back' })
        expect(events).toHaveLength(2)
    })

    it('names the people in the access list once, and leaves a gone account unnamed', async () => {
        const owner = person('owner')
        const admin = person('admin')
        const member = person('member')
        await create(owner)
        expect((await grant(owner, admin.id, { roles: ['project_admin'] })).status).toBe(200)
        expect((await grant(admin, member.id, { roles: ['viewer'] })).status).toBe(200)
        events.length = 0
        peopleCalls.length = 0

        const listed = (await (await call(owner, 'GET', '/web/access')).json()) as {
            items: Array<Record<string, unknown>>
        }
        expect(listed.items).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    userId: member.id,
                    name: 'member',
                    email: `${member.id}@acme.test`,
                    roles: ['viewer'],
                    grantedBy: admin.id,
                    grantedByName: 'admin'
                }),
                expect.objectContaining({
                    userId: admin.id,
                    name: 'admin',
                    email: `${admin.id}@acme.test`,
                    roles: ['project_admin'],
                    grantedBy: owner.id,
                    grantedByName: 'owner'
                })
            ])
        )
        expect(peopleCalls).toHaveLength(1)
        expect(new Set(peopleCalls[0] ?? [])).toEqual(new Set([owner.id, admin.id, member.id]))
        expect(events).toEqual([])

        removeAccount(member.id)
        removeAccount(admin.id)
        peopleCalls.length = 0
        const after = (await (await call(owner, 'GET', '/web/access')).json()) as {
            items: Array<Record<string, unknown>>
        }
        expect(after.items.find((item) => item.userId === member.id)).toMatchObject({
            name: null,
            email: null,
            grantedBy: admin.id,
            grantedByName: null
        })
        expect(after.items.find((item) => item.userId === admin.id)).toMatchObject({
            name: null,
            email: null,
            grantedBy: owner.id,
            grantedByName: 'owner'
        })
        expect(peopleCalls).toHaveLength(1)
    })

    it('stores no roles when the names for the answer cannot be read', async () => {
        const owner = person('owner')
        const member = person('member')
        await create(owner)
        events.length = 0
        peopleFail = true

        expect((await grant(owner, member.id, { roles: ['viewer'] })).status).toBe(500)

        expect(await mine(member)).toMatchObject({ roles: [] })
        expect(events).toEqual([])
    })

    it('finds a member by exact account email for a project admin, and answers alike for anyone else', async () => {
        const lead = person('member')
        const target = person('member')
        const builder = person('member')
        const otherOrg = person('member', other)
        await create(lead)
        expect((await grant(lead, builder.id, { roles: ['viewer'] })).status).toBe(200)
        events.length = 0
        const email = `${target.id}@acme.test`
        const otherEmail = `${otherOrg.id}@acme.test`
        const find = (who: Who, query: string) => call(who, 'GET', `/web/access/people${query}`)

        const found = await find(lead, `?email=${encodeURIComponent(email.toUpperCase())}`)
        expect(found.status).toBe(200)
        expect(found.headers.get('cache-control')).toBe('no-store')
        expect(await found.json()).toEqual({ userId: target.id, name: 'member', email })
        expect(events).toEqual([])

        // No prefix, no other organization, no account that never existed: the same refusal.
        const existing = await find(lead, `?email=${encodeURIComponent(otherEmail)}`)
        const unknown = await find(lead, `?email=${encodeURIComponent('nobody-here@acme.test')}`)
        expect(existing.status).toBe(404)
        expect(existing.headers.get('cache-control')).toBe('no-store')
        expect(unknown.status).toBe(404)
        const said = (await existing.json()) as Record<string, unknown>
        expect(said).toMatchObject({ code: 'access.not_a_member', title: 'Not a member' })
        expect(String(said.hint)).toContain('owner or admin')
        expect(String(said.hint)).toContain('invite')
        expect(said).toEqual(await unknown.json())
        expect(said.words).toEqual({ id: 'access.not_a_member.lookup' })
        expect(JSON.stringify(said)).not.toContain(otherEmail)
        for (const query of [
            `?email=${encodeURIComponent(`x-${email}`)}`,
            `?email=${encodeURIComponent('member@acme.test')}`
        ]) {
            expect((await find(lead, query)).status).toBe(404)
        }
        expect((await find(lead, `?email=${encodeURIComponent(email.split('@')[0] as string)}`)).status).toBe(
            422
        )
        expect(events).toEqual([])

        byEmailCalls.length = 0
        for (const [query, says, id] of [
            ['', 'required', 'missing'],
            ['?email=', 'Not an email address', 'invalid'],
            [`?email=${encodeURIComponent('not-an-email')}`, 'Not an email address', 'invalid'],
            [`?email=${'a'.repeat(321)}@acme.test`, 'at most 320 characters', 'long'],
            [
                `?email=${encodeURIComponent(email)}&email=${encodeURIComponent(email)}`,
                'more than once',
                'repeated'
            ],
            [`?email=${encodeURIComponent('a\u0000@acme.test')}`, 'Not an email address', 'invalid']
        ] as const) {
            const refused = await find(lead, query)
            expect(refused.status, query).toBe(422)
            expect(await named(refused)).toBe('validation.failed.email')
            const body = (await refused.json()) as { errors: Parameters<typeof untold>[0][] }
            expect(body).toMatchObject({
                code: 'validation.failed',
                errors: [
                    {
                        pointer: '/email',
                        code: 'invalid',
                        message: expect.stringContaining(says),
                        words: { id: `validation.email_${id}` }
                    }
                ]
            })
            expect(body.errors.flatMap(untold)).toEqual([])
        }
        // Nothing that was refused was read from the store.
        expect(byEmailCalls).toEqual([])

        const forbidden = await find(builder, `?email=${encodeURIComponent(email)}`)
        expect(forbidden.status).toBe(403)
        expect(await forbidden.json()).toMatchObject({
            code: 'auth.forbidden',
            permission: 'project.access.manage'
        })
        expect(byEmailCalls).toEqual([])

        const stranger = person('owner', other)
        expect((await find(stranger, `?email=${encodeURIComponent(email)}`)).status).toBe(404)
        const nobody = { id: 'x', headers: { origin: BASE } }
        expect((await find(nobody, `?email=${encodeURIComponent(email)}`)).status).toBe(401)
        expect(events).toEqual([])
    })

    it('refuses anyone who is not signed in', async () => {
        const admin = person('admin')
        await create(admin)
        const nobody = { id: 'x', headers: { origin: BASE } }

        expect((await call(nobody, 'GET', '/web/me')).status).toBe(401)
        expect((await call(nobody, 'GET', '/web/access')).status).toBe(401)
    })
})
