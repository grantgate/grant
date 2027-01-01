// SPDX-License-Identifier: Apache-2.0
// GET /api/v1/audit: who may see the log, what a page carries, its filters and its paging, with the real
// SQLite store and Better Auth replaced by a fake.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProjectRole } from '@grantgate/config-model'
import { type OrgScope, uuidv7Generator } from '@grantgate/core'
import type { AuditNameQuery } from '@grantgate/db'
import { openSqlite } from '@grantgate/db'
import { untold } from '@grantgate/words/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fakeAuth, type Person, seatMember } from './auth.fixtures.ts'
import { createDescribedApp as createApp } from './openapi.fixtures.ts'

const BASE = 'https://grant.test'
const ADDRESS = '203.0.113.7'
const AGENT = 'AuditRoutesTest/1.0'
const AT = new Date('2026-12-29T09:00:00Z')

let dir: string
let store: ReturnType<typeof openSqlite>
let app: ReturnType<typeof createApp>
let people: Map<string, Person>
let namesQueries: number
const clock = { now: () => new Date('2026-12-29T10:00:00Z') }
const ids = uuidv7Generator(clock)

const org = ids.next()
const web = ids.next()
const api = ids.next()
let owner: string
let approver: string
let outsider: string
let tokenActor: string

beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'grant-audit-routes-'))
    store = openSqlite(join(dir, 'grant.db'))
    people = new Map()
    namesQueries = 0
    owner = ids.next()
    approver = ids.next()
    outsider = ids.next()
    tokenActor = ids.next()

    for (const [userId, role] of [
        [owner, 'owner', 'owner'],
        [approver, 'member', 'approver'],
        [outsider, 'member', 'outsider']
    ] as const) {
        seatMember(store, { id: ids.next(), userId, organizationId: org, role })
        people.set(userId, { id: userId, active: org, roles: { [org]: role } })
    }

    await store.createProject({ id: web, orgId: org, slug: 'web', name: 'Web', now: clock.now() })
    await store.createProject({ id: api, orgId: org, slug: 'api', name: 'Api', now: clock.now() })
    await store.setProjectRoles(
        { orgId: org },
        {
            projectId: web,
            userId: approver,
            roles: ['approver'] satisfies ProjectRole[],
            expiresAt: null,
            ids: [ids.next()],
            by: owner,
            now: clock.now()
        }
    )

    const event = (seconds: number, more: object) =>
        store.recordAuditEvent({
            id: ids.next(),
            orgId: org,
            occurredAt: new Date(AT.getTime() + seconds * 1000),
            actorType: 'user',
            actorId: owner,
            ip: ADDRESS,
            userAgent: AGENT,
            action: 'project.created',
            subjectType: 'project',
            subjectId: web,
            projectId: web,
            payload: {},
            ...more
        })

    await event(1, {})
    await event(2, {
        actorId: approver,
        action: 'project.role.changed',
        subjectType: 'user',
        subjectId: approver,
        projectId: api,
        payload: { before: [], after: ['approver'] }
    })
    await event(3, {
        actorType: 'token',
        actorId: tokenActor,
        action: 'token.revoked',
        subjectType: 'token',
        subjectId: ids.next(),
        projectId: null
    })
    await event(4, {
        actorType: 'system',
        actorId: 'system',
        action: 'org.member.joined',
        subjectType: 'invitation',
        subjectId: ids.next(),
        projectId: null
    })

    const counting = {
        ...store,
        async listAuditNames(scope: OrgScope, wanted: AuditNameQuery) {
            namesQueries++
            return store.listAuditNames(scope, wanted)
        }
    }
    app = createApp({
        version: '0.0.0-test',
        baseUrl: BASE,
        identity: {
            auth: fakeAuth(people, clock.now),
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
            audit: { store: counting, clock }
        }
    })
})
afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
})

const get = (user: string, query = '') =>
    app.request(`${BASE}/api/v1/audit${query}`, {
        headers: { cookie: `__Host-grant_session=${user}`, origin: BASE }
    })
const page = async (user: string, query = '') => {
    const response = await get(user, query)

    return { status: response.status, body: (await response.json()) as Record<string, any> }
}

describe('GET /api/v1/audit', () => {
    it('shows an organization’s log, newest first, with names looked up once a page', async () => {
        const { status, body } = await page(owner)

        expect(status).toBe(200)
        expect(body.items).toHaveLength(4)
        expect(namesQueries).toBe(1)
        expect(body.items.map((item: any) => item.action)).toEqual([
            'org.member.joined',
            'token.revoked',
            'project.role.changed',
            'project.created'
        ])
        expect(body.items[3]).toEqual({
            id: expect.any(String),
            at: new Date(AT.getTime() + 1000).toISOString(),
            action: 'project.created',
            actor: { type: 'user', id: owner, name: 'owner' },
            subject: { type: 'project', id: web, name: 'Web' },
            project: { id: web, slug: 'web', name: 'Web' },
            ip: ADDRESS,
            userAgent: AGENT,
            payload: {}
        })
        // A person who is gone has a null name; a token row that is gone leaves the subject unnamed.
        expect(body.items[2].actor).toEqual({ type: 'user', id: approver, name: 'member' })
        expect(body.items[2].subject).toEqual({ type: 'user', id: approver, name: 'member' })
        expect(body.items[1].actor).toEqual({ type: 'token', id: tokenActor, name: null })
        expect(body.items[1].subject).toEqual({ type: 'token', id: expect.any(String) })
        expect(body.items[0].actor).toEqual({ type: 'system', id: 'system', name: null })
    })

    it('refuses someone with no audit.read, and asks for a project where a project role has it', async () => {
        const none = await page(outsider)
        expect(none.status).toBe(403)
        expect(none.body).toMatchObject({ code: 'auth.forbidden', permission: 'audit.read' })
        expect(none.body.detail).toContain('?project=')

        const noProject = await page(approver)
        expect(noProject.status).toBe(403)
        expect(noProject.body.detail).toContain('audit.read')
    })

    it('shows a project alone to its project role, without the caller’s address', async () => {
        const { status, body } = await page(approver, '?project=web')

        expect(status).toBe(200)
        // The project's own event alone: the role change in the other project is not here.
        expect(body.items).toHaveLength(1)
        expect(body.items[0].subject).toEqual({ type: 'project', id: web, name: 'Web' })
        expect(body.items[0]).not.toHaveProperty('ip')
        expect(body.items[0]).not.toHaveProperty('userAgent')
        expect(namesQueries).toBe(1)
    })

    it('filters by project, actor, action and time, and pages with the cursor', async () => {
        const first = await page(owner, '?limit=1')
        expect(first.body.items).toHaveLength(1)
        expect(first.body.nextCursor).toEqual(expect.any(String))
        const next = await page(owner, `?limit=3&cursor=${first.body.nextCursor}`)
        expect(next.body.items.map((item: any) => item.action)).toEqual([
            'token.revoked',
            'project.role.changed',
            'project.created'
        ])
        expect(next.body.nextCursor).toBeNull()

        expect((await page(owner, '?action=project.role.changed')).body.items).toHaveLength(1)
        expect((await page(owner, `?actor=user:${owner}`)).body.items).toHaveLength(1)
        expect((await page(owner, `?actor=${approver}`)).body.items).toHaveLength(1)
        const from = new Date(AT.getTime() + 2000).toISOString()
        const to = new Date(AT.getTime() + 3000).toISOString()
        expect(
            (await page(owner, `?from=${from}&to=${to}`)).body.items.map((item: any) => item.action)
        ).toEqual(['token.revoked', 'project.role.changed'])
        expect((await page(owner, '?project=api')).body.items.map((item: any) => item.action)).toEqual([
            'project.role.changed'
        ])
    })

    it('refuses a project where the caller has no audit.read, and a member with none at all', async () => {
        // The approver has audit.read through the web project only.
        const other = await page(approver, '?project=api')
        expect(other.status).toBe(403)
        expect(other.body).toMatchObject({ code: 'auth.forbidden', permission: 'audit.read' })

        const outsiderProject = await page(outsider, '?project=web')
        expect(outsiderProject.status).toBe(403)
        expect(outsiderProject.body).toMatchObject({ code: 'auth.forbidden', permission: 'audit.read' })
    })

    it('accepts the member actions as filters, as the catalogue lists them', async () => {
        for (const action of ['org.member.removed', 'org.member.role_changed']) {
            expect((await page(owner, `?action=${action}`)).status).toBe(200)
        }
    })

    it('filters an actor by kind as well as id, and matches a UUID in any case', async () => {
        expect((await page(owner, '?actor=user:system')).body.items).toEqual([])
        expect(
            (await page(owner, '?actor=system:system')).body.items.map((item: any) => item.action)
        ).toEqual(['org.member.joined'])
        expect((await page(owner, '?actor=system')).body.items).toHaveLength(1)
        expect((await page(owner, `?actor=token:${tokenActor}`)).body.items).toHaveLength(1)
        expect((await page(owner, `?actor=user:${owner.toUpperCase()}`)).body.items).toHaveLength(1)
        expect((await page(owner, `?actor=${approver.toUpperCase()}`)).body.items).toHaveLength(1)
        expect((await page(owner, `?actor=${tokenActor}`)).body.items).toHaveLength(1)
    })

    it('refuses what it cannot filter by, saying what to write instead', async () => {
        const unknown = await page(owner, '?action=run.exploded')
        expect(unknown.status).toBe(422)
        expect(unknown.body.detail).toContain('run.started')
        expect(unknown.body.errors).toEqual([
            { pointer: '/action', code: 'invalid', message: expect.any(String) }
        ])

        expect((await page(owner, '?limit=101')).status).toBe(422)
        expect((await page(owner, '?limit=101')).body.errors[0].message).toContain('1 to 100')
        expect((await page(owner, '?cursor=not-a-cursor')).status).toBe(422)
        expect((await page(owner, `?actor=robot:me`)).status).toBe(422)
        expect((await page(owner, '?from=2026-12-29T10:00:00.000Z&to=2026-12-29T09:00:00Z')).status).toBe(422)
        expect((await page(owner, '?project=nope')).status).toBe(404)
    })

    it.each([
        ['?limit=1&limit=2', 'validation.failed.audit_repeated', { filter: 'limit' }],
        ['?actor=', 'validation.failed.audit_actor', { max: 200 }],
        [
            '?actor=robot:me',
            'validation.failed.audit_actor_kind',
            { kinds: ['user', 'token', 'run_token', 'system', 'connection', 'agent'] }
        ],
        ['?action=run.exploded', 'validation.failed.audit_action', undefined],
        ['?project=', 'validation.failed.audit_project', { max: 200 }],
        ['?from=today', 'validation.failed.audit_time', { filter: 'From' }],
        ['?to=today', 'validation.failed.audit_time', { filter: 'To' }],
        ['?from=2026-12-29T10:00:00Z&to=2026-12-29T09:00:00Z', 'validation.failed.audit_order', undefined],
        ['?limit=101', 'validation.failed.audit_limit', { max: 100 }],
        ['?cursor=no', 'validation.failed.audit_cursor', undefined],
        ['?limit=0&cursor=no', 'validation.failed.audit_filters', { limit: 'limit', cursor: 'cursor' }],
        [
            '?actor=team:x&from=then&from=now&to=later',
            'validation.failed.audit_filters',
            { actor: 'actor_kind', from: 'repeated', to: 'time', project: 'none' }
        ],
        ['?project=nope', 'not_found.audit_project', { project: 'nope' }]
    ])('names why %s cannot be listed', async (query, id, params) => {
        const { body } = await page(owner, query)

        expect(body.words).toMatchObject({ id, ...(params && { params }) })
        expect(untold(body)).toEqual([])
    })

    it('names who may not read', async () => {
        expect((await page(outsider)).body.words).toEqual({ id: 'auth.forbidden.audit' })
        expect((await page(approver, '?project=api')).body.words).toEqual({
            id: 'auth.forbidden.audit_project'
        })
    })
})
