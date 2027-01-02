// SPDX-License-Identifier: Apache-2.0
// What the recorder keeps of each governance event: the story, never a secret, a token, an address, an email
// or a person's name; and a failed write that never fails the request.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AUDIT_ACTIONS } from '@grantgate/config-model'
import { uuidv7Generator } from '@grantgate/core'
import type { AuditStore, NewAuditEvent } from '@grantgate/db'
import { openSqlite } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    type AuditEvent,
    actorOf,
    createAuditRecorder,
    MAX_USER_AGENT,
    memberReports
} from './audit-record.ts'
import { fakeAuth, type Person, seatMember } from './auth.fixtures.ts'
import { createDescribedApp as createApp } from './openapi.fixtures.ts'
import type { ProjectEvent } from './projects.ts'

const SECRET = 'sk_live_do_not_keep'
const EMAIL = 'person@acme.test'
const TOKEN = 'grant_ci_7Hq2_secret'
const PERSON = 'Pat Person'
const REASON = 'Please split this change.'
const ADDRESS = '203.0.113.7'
const USER_AGENT = 'Agent/1.0 (a browser)'

const now = new Date('2026-12-12T10:00:00Z')
const clock = { now: () => now }
const ids = uuidv7Generator(clock)

const org = ids.next()
const projectId = ids.next()
const otherId = ids.next()
const actor = `user:${ids.next()}`

const caller = { ip: ADDRESS, userAgent: USER_AGENT }

/** The fields a route must not leak, put on every event as if the type had grown them. */
const leaks = { email: EMAIL, secret: SECRET, token: TOKEN, person: PERSON, value: SECRET }

describe('the audit recorder', () => {
    let rows: NewAuditEvent[]
    let stored: AuditEvent[]
    let recorder: ReturnType<typeof createAuditRecorder>
    let errorLog: ReturnType<typeof vi.fn>
    let log: { error: (fields: object, message: string) => void }

    beforeEach(() => {
        rows = []
        stored = []
        errorLog = vi.fn()
        log = { error: errorLog as (fields: object, message: string) => void }
        recorder = createAuditRecorder({
            audit: {
                recordAuditEvent: async (event) => void rows.push(event),
                getAuditEvent: async (id) => rows.find((row) => row.id === id)
            },
            clock,
            ids,
            log
        })
    })

    const event = (each: AuditEvent) => {
        stored.push(each)
        return recorder.record(each)
    }

    /** The events of the governance part, each with all it carries and the fields it must drop. */
    const events: AuditEvent[] = [
        {
            type: 'setup.completed',
            userId: actor.slice(5),
            organizationId: org
        },
        {
            type: 'project.created',
            projectId,
            orgId: org,
            actor
        },
        {
            type: 'project.renamed',
            projectId,
            orgId: org,
            actor,
            name: 'Web'
        },
        { type: 'project.archived', projectId, orgId: org, actor },
        { type: 'project.restored', projectId, orgId: org, actor },
        {
            type: 'config.revision.submitted',
            projectId,
            orgId: org,
            revisionId: otherId,
            actor,
            summary: { added: 1, removed: 0, changed: 2, touchesProtected: false }
        },
        {
            type: 'config.revision.approved',
            projectId,
            orgId: org,
            revisionId: otherId,
            actor,
            number: 4
        },
        {
            type: 'config.revision.published',
            projectId,
            orgId: org,
            revisionId: otherId,
            actor,
            number: 4,
            summary: { added: 1, removed: 0, changed: 2, touchesProtected: true }
        },
        {
            type: 'config.revision.changes_requested',
            projectId,
            orgId: org,
            revisionId: otherId,
            actor,
            reason: REASON
        },
        {
            type: 'config.revision.withdrawn',
            projectId,
            orgId: org,
            revisionId: otherId,
            actor
        },
        {
            type: 'config.revision.discarded',
            projectId,
            orgId: org,
            revisionId: otherId,
            actor
        },
        {
            type: 'config.revision.restored',
            projectId,
            orgId: org,
            revisionId: otherId,
            actor,
            source: { revisionId: projectId, number: 3 }
        },
        {
            type: 'project.role.changed',
            orgId: org,
            projectId,
            userId: actor.slice(5),
            before: ['viewer'],
            roles: ['builder', 'viewer'],
            expiresAt: '2026-12-19T10:00:00.000Z',
            actor
        },
        {
            type: 'org.member.invited',
            orgId: org,
            invitationId: otherId,
            role: 'member',
            actor
        },
        {
            type: 'org.member.invitation_withdrawn',
            orgId: org,
            invitationId: otherId,
            actor
        },
        {
            type: 'org.member.joined',
            orgId: org,
            invitationId: otherId,
            role: 'member',
            actor
        },
        {
            type: 'org.member.removed',
            orgId: org,
            userId: actor.slice(5),
            role: 'admin',
            actor
        },
        {
            type: 'org.member.role_changed',
            orgId: org,
            userId: actor.slice(5),
            before: 'admin',
            after: 'owner',
            actor
        },
        {
            type: 'connection.created',
            connectionId: otherId,
            orgId: org,
            actor,
            kind: 'github',
            secretsWritten: ['GITHUB_TOKEN']
        },
        {
            type: 'connection.updated',
            connectionId: otherId,
            orgId: org,
            actor,
            kind: 'github',
            secretsWritten: ['GITHUB_TOKEN'],
            secretsRemoved: ['OLD_TOKEN']
        },
        {
            type: 'connection.limited',
            connectionId: otherId,
            orgId: org,
            actor,
            name: 'GitHub',
            projects: { before: null, after: [{ id: projectId, slug: 'web' }] },
            protectedOnly: { before: false, after: true }
        },
        {
            type: 'connection.deleted',
            connectionId: otherId,
            orgId: org,
            actor,
            kind: 'github',
            name: 'GitHub'
        },
        {
            type: 'secret.written',
            orgId: org,
            projectId,
            secretId: otherId,
            connectionId: otherId,
            name: 'API_TOKEN',
            version: 4,
            fingerprint: 'fedcba',
            actor
        },
        {
            type: 'secret.deleted',
            orgId: org,
            projectId,
            secretId: otherId,
            connectionId: otherId,
            name: 'API_TOKEN',
            version: 3,
            fingerprint: 'abcdef',
            actor
        },
        {
            type: 'token.created',
            tokenId: otherId,
            orgId: org,
            actor,
            scopes: ['release.create'],
            projectId
        },
        { type: 'token.revoked', tokenId: otherId, orgId: org, actor, projectId },
        {
            type: 'legacy_shim.settings_saved',
            orgId: org,
            actor,
            repositories: [{ repository: 'acme/web', before: null, after: { project: 'web' } }]
        },
        {
            type: 'legacy_shim.secret_written',
            orgId: org,
            actor,
            version: 2,
            fingerprint: 'abcdef'
        }
    ].map((each) => ({ ...each, ...caller, ...leaks })) as unknown as AuditEvent[]

    it('records each event with the story it tells and nothing of what it carries besides', async () => {
        for (const each of events) await event(each)

        const kept = JSON.stringify(rows)

        expect(rows).toHaveLength(events.length)
        for (const leak of [SECRET, EMAIL, TOKEN, PERSON]) {
            expect(kept).not.toContain(leak)
        }
        for (const row of rows) expect(AUDIT_ACTIONS).toContain(row.action)
        for (const row of rows) {
            expect(row.actorType).toBe('user')
            expect(row.actorId).toBe(actor.slice(5))
            expect(row.ip).toBe(ADDRESS)
            expect(row.userAgent).toBe(USER_AGENT)
        }
    })

    it('keeps of a test card its channel, what became of it and where it went', async () => {
        const tested = {
            type: 'channel.tested',
            orgId: org,
            projectId,
            channelId: 'releases',
            actor,
            ...caller
        }
        const where = { connection: otherId, mode: 'webhook', target: 'ROOM_HOOK' } as const

        await event({ ...tested, ...where, outcome: 'sent' } as AuditEvent)
        await event({ ...tested, outcome: 'failed' } as AuditEvent)

        const subject = { subjectType: 'channel', subjectId: 'releases', projectId }
        expect(rows.map((row) => row.action)).toEqual(['channel.tested', 'channel.tested'])
        expect(rows[0]).toMatchObject(subject)
        expect(rows.map((row) => row.payload)).toEqual([{ outcome: 'sent', ...where }, { outcome: 'failed' }])
    })

    it('gives each action the subject and payload that tell its story', async () => {
        const by = (type: AuditEvent['type']) => events.find((each) => each.type === type) as AuditEvent

        await event(by('project.renamed') as AuditEvent)
        expect(rows[0]?.payload).toEqual({ name: 'Web' })
        expect(rows[0]).toMatchObject({ action: 'project.renamed', subjectType: 'project', projectId })

        const revision = { subjectType: 'config_revision', subjectId: otherId, projectId }
        for (const each of [
            'config.revision.submitted',
            'config.revision.approved',
            'config.revision.published',
            'config.revision.changes_requested',
            'config.revision.withdrawn',
            'config.revision.discarded',
            'config.revision.restored'
        ] as const) {
            await event(by(each) as AuditEvent)
            expect(rows.at(-1)).toMatchObject(revision)
            expect(rows.at(-1)?.payload).toEqual(payloadOf(each))
        }

        await event(by('project.role.changed') as AuditEvent)
        expect(rows.at(-1)).toMatchObject({ subjectType: 'user', subjectId: actor.slice(5), projectId })
        expect(rows.at(-1)?.payload).toEqual({
            before: ['viewer'],
            after: ['builder', 'viewer'],
            expiresAt: '2026-12-19T10:00:00.000Z'
        })

        for (const each of [
            'org.member.invited',
            'org.member.invitation_withdrawn',
            'org.member.joined'
        ] as const) {
            await event(by(each) as AuditEvent)
            expect(rows.at(-1)).toMatchObject({ subjectType: 'invitation', subjectId: otherId })
        }

        await event(by('org.member.removed') as AuditEvent)
        expect(rows.at(-1)).toMatchObject({
            action: 'org.member.removed',
            subjectType: 'user',
            subjectId: actor.slice(5),
            projectId: null
        })
        expect(rows.at(-1)?.payload).toEqual({ role: 'admin' })

        await event(by('org.member.role_changed') as AuditEvent)
        expect(rows.at(-1)).toMatchObject({
            action: 'org.member.role_changed',
            subjectType: 'user',
            subjectId: actor.slice(5),
            projectId: null
        })
        expect(rows.at(-1)?.payload).toEqual({ before: 'admin', after: 'owner' })

        await event(by('connection.updated') as AuditEvent)
        expect(rows.at(-1)).toMatchObject({ subjectType: 'connection', subjectId: otherId })
        expect(rows.at(-1)?.payload).toEqual({
            kind: 'github',
            secretsWritten: ['GITHUB_TOKEN'],
            secretsRemoved: ['OLD_TOKEN']
        })
        await event(by('connection.deleted') as AuditEvent)
        expect(rows.at(-1)?.payload).toEqual({ kind: 'github', name: 'GitHub' })

        await event(by('connection.limited') as AuditEvent)
        expect(rows.at(-1)).toMatchObject({
            action: 'connection.limited',
            subjectType: 'connection',
            subjectId: otherId,
            projectId: null
        })
        expect(rows.at(-1)?.payload).toEqual({
            name: 'GitHub',
            projects: { before: null, after: [{ id: projectId, slug: 'web' }] },
            protectedOnly: { before: false, after: true }
        })

        await event(by('secret.written') as AuditEvent)
        expect(rows.at(-1)).toMatchObject({ action: 'secret.written', subjectType: 'secret', projectId })
        expect(rows.at(-1)?.payload).toMatchObject({ name: 'API_TOKEN', version: 4, fingerprint: 'fedcba' })

        await event(by('secret.deleted') as AuditEvent)
        expect(rows.at(-1)).toMatchObject({ subjectType: 'secret', subjectId: otherId, projectId })
        expect(rows.at(-1)?.payload).toEqual({
            name: 'API_TOKEN',
            connectionId: otherId,
            version: 3,
            fingerprint: 'abcdef'
        })

        await event(by('token.created') as AuditEvent)
        expect(rows.at(-1)).toMatchObject({ subjectType: 'token', subjectId: otherId, projectId })
        expect(rows.at(-1)?.payload).toEqual({ scopes: ['release.create'], projectId })
        await event(by('token.revoked') as AuditEvent)
        expect(rows.at(-1)).toMatchObject({ subjectType: 'token', projectId })

        await event(by('legacy_shim.secret_written') as AuditEvent)
        expect(rows.at(-1)?.payload).toEqual({ version: 2, fingerprint: 'abcdef' })

        await event(by('setup.completed') as AuditEvent)
        expect(rows.at(-1)).toMatchObject({ subjectType: 'organization', subjectId: org })
    })

    function payloadOf(type: AuditEvent['type']) {
        switch (type) {
            case 'config.revision.submitted':
                return { summary: { added: 1, removed: 0, changed: 2, touchesProtected: false } }
            case 'config.revision.approved':
                return { number: 4 }
            case 'config.revision.published':
                return {
                    number: 4,
                    summary: { added: 1, removed: 0, changed: 2, touchesProtected: true }
                }
            case 'config.revision.changes_requested':
                return { reason: REASON }
            case 'config.revision.restored':
                return { source: { revisionId: projectId, number: 3 } }
            default:
                return {}
        }
    }

    it('cuts a long user agent at 256 characters, and keeps none of the caller', async () => {
        const long = 'x'.repeat(MAX_USER_AGENT + 100)
        await event({ ...(events[1] as AuditEvent), userAgent: long } as AuditEvent)
        await event({ ...(events[1] as AuditEvent), ip: null, userAgent: null } as AuditEvent)

        expect(rows[0]?.userAgent).toHaveLength(MAX_USER_AGENT)
        expect(rows[1]).toMatchObject({ ip: null, userAgent: null })
    })

    it('logs a route event it cannot read as a row, without writing one', async () => {
        const odd = { ...(events[1] as AuditEvent), userAgent: 7 } as unknown as AuditEvent
        await expect(recorder.record(odd)).resolves.toBeUndefined()

        expect(rows).toEqual([])
        expect(errorLog).toHaveBeenCalledWith(
            { event: odd, errorName: 'TypeError' },
            'could not record an audit event'
        )
    })

    it('takes an actor with its kind, and system for one that names none', () => {
        expect(actorOf('user:8f14')).toEqual({ type: 'user', id: '8f14' })
        expect(actorOf('token:ab12')).toEqual({ type: 'token', id: 'ab12' })
        expect(actorOf('run_token:cd34')).toEqual({ type: 'run_token', id: 'cd34' })
        expect(actorOf('connection:ef56')).toEqual({ type: 'connection', id: 'ef56' })
        expect(actorOf('agent:0123')).toEqual({ type: 'agent', id: '0123' })
        expect(actorOf('system')).toEqual({ type: 'system', id: 'system' })
    })

    it('uses the stored time of the action when the event carries one', async () => {
        const at = new Date('2026-12-01T09:00:00.000Z')
        await event({ ...(events[1] as AuditEvent), at } as AuditEvent)
        expect(rows[0]?.occurredAt).toEqual(at)
    })

    it('derives one id per run action, and takes a repeated record as already recorded', async () => {
        const seen = new Map<string, NewAuditEvent>()
        const errors: object[] = []
        const runRecording = createAuditRecorder({
            audit: {
                recordAuditEvent: async (event) => {
                    if (seen.has(event.id)) throw new Error('audit_event is append-only: already there')
                    seen.set(event.id, event)
                },
                getAuditEvent: async (id) => seen.get(id)
            },
            clock,
            ids,
            log: { error: (fields) => errors.push(fields) }
        })
        const runId = ids.next()
        const runEvent = {
            type: 'run.approved' as const,
            orgId: org,
            actor,
            runId,
            projectId,
            actionId: 'ship',
            environmentId: 'staging',
            number: 1,
            releaseTag: 'v1.2.0',
            ...caller
        }
        await runRecording.record(runEvent)
        await runRecording.record(runEvent)

        expect(seen.size).toBe(1)
        expect([...seen.keys()][0]).toMatch(
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/
        )
        expect(errors).toEqual([])
        // Another actor or action is another event.
        await runRecording.record({ ...runEvent, actor: `user:${ids.next()}` })
        await runRecording.record({ ...runEvent, type: 'run.finished' })
        expect(seen.size).toBe(3)
    })

    it('still logs a run event that failed for another reason', async () => {
        const failing = createAuditRecorder({
            audit: {
                recordAuditEvent: async () => Promise.reject(new Error('down')),
                getAuditEvent: async () => undefined
            },
            clock,
            ids,
            log
        })
        const runEvent = {
            type: 'run.approved' as const,
            orgId: org,
            actor,
            runId: ids.next(),
            projectId,
            actionId: 'ship',
            environmentId: 'staging',
            number: 1,
            releaseTag: 'v1.2.0',
            ...caller
        }
        await failing.record(runEvent)
        expect(errorLog).toHaveBeenCalledWith(
            { event: runEvent, errorName: 'Error' },
            'could not record an audit event'
        )
    })

    it('records what sign-in tells of a member', async () => {
        const reports = memberReports((each) => void event(each))
        const about = { organizationId: org, userId: otherId, actor: actor.slice(5), ...caller }

        reports.onMemberRoleChanged({ ...about, before: 'member', after: 'admin' })
        reports.onRolesTaken({ ...about, projectId, roles: ['builder', 'viewer'] })
        reports.onMemberRemoved({ ...about, role: 'admin', actor: null })
        await recorder.settled()

        const row = {
            orgId: org,
            subjectType: 'user',
            subjectId: otherId,
            ip: ADDRESS,
            userAgent: USER_AGENT
        }
        const person = { ...row, actorType: 'user', actorId: actor.slice(5) }
        expect(rows).toMatchObject([
            {
                ...person,
                action: 'org.member.role_changed',
                projectId: null,
                payload: { before: 'member', after: 'admin' }
            },
            {
                ...person,
                action: 'project.role.changed',
                projectId,
                payload: { before: ['builder', 'viewer'], after: [] }
            },
            {
                ...row,
                actorType: 'system',
                action: 'org.member.removed',
                projectId: null,
                payload: { role: 'admin' }
            }
        ])
    })

    it('waits for writes that have begun in settled()', async () => {
        let release: () => void = () => {}
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        let finished = false
        const slow = createAuditRecorder({
            audit: {
                recordAuditEvent: async () => {
                    await gate
                    finished = true
                },
                getAuditEvent: async () => undefined
            },
            clock,
            ids,
            log
        })
        void slow.record(events[1] as AuditEvent)
        let settled = false
        const waiting = slow.settled().then(() => {
            settled = true
        })
        await Promise.resolve()
        expect(settled).toBe(false)
        release()
        await waiting
        expect(finished).toBe(true)
    })

    it('cuts the user agent where the caller is read, so the log line keeps the cut one', async () => {
        const { Hono } = await import('hono')
        const { callerOf, MAX_USER_AGENT: LIMIT } = await import('./client-ip.ts')
        const tiny = new Hono()
        tiny.get('/', (c) => c.json(callerOf(c, () => ADDRESS)))
        const answer = (await (
            await tiny.request('/', { headers: { 'user-agent': 'x'.repeat(LIMIT + 50) } })
        ).json()) as { ip: string; userAgent: string }

        expect(answer).toEqual({ ip: ADDRESS, userAgent: 'x'.repeat(LIMIT) })
    })

    it('logs a failed write with the whole event, and does not reject', async () => {
        const refused = createAuditRecorder({
            audit: {
                recordAuditEvent: async () => Promise.reject(new Error('down')),
                getAuditEvent: async () => undefined
            },
            clock,
            ids,
            log
        })
        for (const each of [events[1], events.find((one) => one.type === 'org.member.removed')]) {
            await expect(refused.record(each as AuditEvent)).resolves.toBeUndefined()
            expect(errorLog).toHaveBeenCalledWith(
                { event: each, errorName: 'Error' },
                'could not record an audit event'
            )
        }
    })
})

describe('recording over HTTP', () => {
    let dir: string
    let store: ReturnType<typeof openSqlite>
    let people: Map<string, Person>
    let app: ReturnType<typeof createApp>
    let errors: object[]
    const member = ids.next()

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'grant-audit-record-'))
        store = openSqlite(join(dir, 'grant.db'))
        people = new Map()
        errors = []
        seatMember(store, {
            id: ids.next(),
            userId: member,
            organizationId: org,
            role: 'owner'
        })
        people.set(member, { id: member, active: org, roles: { [org]: 'owner' } })
    })
    afterEach(() => {
        store.close()
        rmSync(dir, { recursive: true, force: true })
    })

    const build = (audit: Pick<AuditStore, 'recordAuditEvent' | 'getAuditEvent'>) => {
        const recorder = createAuditRecorder({
            audit,
            clock,
            ids,
            log: { error: (fields) => errors.push(fields) }
        })
        const recorded: Promise<void>[] = []
        app = createApp({
            version: '0.0.0-test',
            baseUrl: 'https://grant.test',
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
                clientIp: () => ADDRESS,
                projects: {
                    store,
                    clock,
                    ids,
                    onProjectEvent: (event: ProjectEvent) => void recorded.push(recorder.record(event))
                }
            }
        })
        return recorded
    }

    const createProject = () =>
        app.request('/api/v1/projects', {
            method: 'POST',
            headers: {
                cookie: `__Host-grant_session=${member}`,
                'content-type': 'application/json',
                origin: 'https://grant.test',
                'user-agent': USER_AGENT
            },
            body: JSON.stringify({ slug: 'web', name: 'Web' })
        })

    it('records a project created with the caller’s address and user agent', async () => {
        const recorded = build(store)
        const answer = await createProject()
        expect(answer.status).toBe(201)
        await Promise.all(recorded)

        const [row] = await store.listAuditEvents({ orgId: org, limit: 1 })
        expect(row).toMatchObject({
            action: 'project.created',
            actorType: 'user',
            actorId: member,
            ip: ADDRESS,
            userAgent: USER_AGENT,
            subjectType: 'project',
            payload: {}
        })
        expect(row?.subjectId).toBe(((await answer.json()) as { id: string }).id)
    })

    it('answers the change as stored when the record fails, and logs the whole event', async () => {
        build({
            recordAuditEvent: (_event: NewAuditEvent) => Promise.reject(new Error('audit is down')),
            getAuditEvent: async () => undefined
        })
        const answer = await createProject()

        expect(answer.status).toBe(201)
        await vi.waitFor(() => expect(errors).toHaveLength(1))
        expect(errors[0]).toMatchObject({
            event: {
                type: 'project.created',
                orgId: org,
                actor: `user:${member}`,
                ip: ADDRESS,
                userAgent: USER_AGENT
            }
        })
    })
})
