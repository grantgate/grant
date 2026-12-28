// SPDX-License-Identifier: Apache-2.0
// AuditStore contract: recording one action and reading the log newest first, on SQLite, D1 and Postgres.

import { type SQL, sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { AuditEventRow, NewAuditEvent } from './audit-store.ts'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import type { PgDb } from './pg-store.ts'
import type { SqliteDb } from './sqlite-store.ts'
import type { Store } from './store.ts'

describe.each(harnesses)('AuditStore on %s', (_dialect, make) => {
    let harness: Harness
    let store: Store
    let orgId: string

    const execute = async (statement: SQL, readRows = false) => {
        const { db, provider } = store.authDatabase
        try {
            if (provider === 'pg') {
                return await (readRows
                    ? (db as PgDb).execute(statement, 'objects')
                    : (db as PgDb).execute(statement))
            }
            return await (readRows ? (db as SqliteDb).all(statement) : (db as SqliteDb).run(statement))
        } catch (error) {
            if (error instanceof Error && error.cause instanceof Error) throw error.cause
            throw error
        }
    }

    beforeAll(async () => {
        harness = make()
        store = await harness.open()
    })
    afterAll(async () => {
        try {
            await store?.close()
        } finally {
            await harness?.dispose()
        }
    })
    beforeEach(async () => {
        orgId = ids.next()
        await execute(sql`INSERT INTO auth_organization (id, name, slug, created_at)
            VALUES (${orgId}, 'Acme', ${orgId}, ${clock.now().toISOString()})`)
    })

    const event = (values: Partial<NewAuditEvent> = {}): NewAuditEvent => ({
        id: ids.next(),
        orgId,
        occurredAt: clock.now(),
        actorType: 'user',
        actorId: ids.next(),
        ip: null,
        userAgent: null,
        action: 'project.created',
        subjectType: 'project',
        subjectId: ids.next(),
        projectId: null,
        payload: {},
        ...values
    })

    const idsOf = (rows: readonly Pick<AuditEventRow, 'id'>[]) => rows.map((row) => row.id)
    /** Drizzle's outer error reports the SQL: assert the database's actual reason for refusal. */
    const refusal = (call: Promise<unknown>) =>
        call.catch((error: unknown) => {
            throw error instanceof Error && error.cause instanceof Error ? error.cause : error
        })

    it('records an event and reads it back, with its payload and caller', async () => {
        const at = new Date(clock.now().getTime() + 1000)
        const recorded = event({
            occurredAt: at,
            actorType: 'token',
            actorId: ids.next(),
            ip: '203.0.113.7',
            userAgent: 'Release pipeline',
            action: 'release.announced',
            subjectType: 'release',
            subjectId: ids.next(),
            projectId: ids.next(),
            payload: { number: 3, tag: 'v1.2.3', scopes: ['release.create'], nested: { a: [1, true] } }
        })

        await store.recordAuditEvent(recorded)
        const [read] = await store.listAuditEvents({ orgId, limit: 1 })

        expect(read).toEqual({ ...recorded, payload: recorded.payload })
    })

    it('reads the newest first, ties in an instant by id descending', async () => {
        const at = clock.now()
        const first = event({ occurredAt: at })
        const second = event({ occurredAt: at })
        const third = event({ occurredAt: new Date(at.getTime() - 1000) })

        for (const each of [first, second, third]) await store.recordAuditEvent(each)

        expect(idsOf(await store.listAuditEvents({ orgId, limit: 10 }))).toEqual([
            second.id,
            first.id,
            third.id
        ])
    })

    it('pages through the log with the time and id of the last row', async () => {
        const at = clock.now()
        const made = [
            event({ occurredAt: at }),
            event({ occurredAt: at }),
            event({ occurredAt: at })
        ] as const

        for (const each of made) await store.recordAuditEvent(each)

        const newest = await store.listAuditEvents({ orgId, limit: 2 })
        expect(idsOf(newest)).toEqual([made[2].id, made[1].id])
        const [last] = newest.slice(-1)
        const next = await store.listAuditEvents({
            orgId,
            limit: 2,
            after: { occurredAt: last?.occurredAt as Date, id: last?.id as string }
        })

        expect(idsOf(next)).toEqual([made[0].id])
        expect(
            idsOf(
                await store.listAuditEvents({
                    orgId,
                    limit: 2,
                    // Ids in upper case are the same ids on every dialect.
                    after: { occurredAt: at, id: made[1].id.toUpperCase() }
                })
            )
        ).toEqual([made[0].id])
    })

    it('filters by project, actor, action and time, always within one organization', async () => {
        const other = ids.next()
        const otherEvent = event({ orgId: other })
        await execute(sql`INSERT INTO auth_organization (id, name, slug, created_at)
            VALUES (${other}, 'Other', ${other}, ${clock.now().toISOString()})`)
        await store.recordAuditEvent(otherEvent)

        const project = ids.next()
        const actor = ids.next()
        const action = 'run.cancelled'
        const older = event({ occurredAt: new Date(clock.now().getTime() - 2000) })
        const mine = event({
            occurredAt: new Date(clock.now().getTime() - 1000),
            projectId: project,
            actorId: actor,
            action
        })
        const newer = event({ occurredAt: clock.now(), projectId: project, actorId: actor })

        for (const each of [older, mine, newer]) await store.recordAuditEvent(each)

        const page = (query: Partial<Parameters<typeof store.listAuditEvents>[0]> = {}) =>
            store.listAuditEvents({ orgId, limit: 10, ...query })

        expect(idsOf(await page())).toEqual([newer.id, mine.id, older.id])
        expect(idsOf(await page({ projectId: project }))).toEqual([newer.id, mine.id])
        expect(idsOf(await page({ actorId: actor }))).toEqual([newer.id, mine.id])
        expect(idsOf(await page({ action }))).toEqual([mine.id])
        expect(idsOf(await page({ projectId: project, actorId: actor, action }))).toEqual([mine.id])
        expect(idsOf(await page({ from: mine.occurredAt }))).toEqual([newer.id, mine.id])
        expect(idsOf(await page({ to: older.occurredAt }))).toEqual([older.id])
        expect(idsOf(await page({ from: older.occurredAt, to: newer.occurredAt }))).toEqual([
            newer.id,
            mine.id,
            older.id
        ])
        expect(idsOf(await page({ projectId: ids.next() }))).toEqual([])
        expect(idsOf(await store.listAuditEvents({ orgId: other, limit: 10 }))).toEqual([otherEvent.id])
    })

    it('matches an organization and a project given in upper case, and finds nothing for a bad id', async () => {
        const project = ids.next()
        const made = event({ projectId: project })
        await store.recordAuditEvent(made)

        expect(
            idsOf(
                await store.listAuditEvents({
                    orgId: orgId.toUpperCase(),
                    projectId: project.toUpperCase(),
                    limit: 10
                })
            )
        ).toEqual([made.id])
        expect(await store.listAuditEvents({ orgId: 'not-a-uuid', limit: 10 })).toEqual([])
        expect(await store.listAuditEvents({ orgId, projectId: 'not-a-uuid', limit: 10 })).toEqual([])
    })

    it('holds no more than the limit asked for', async () => {
        for (let index = 0; index < 3; index++) {
            clock.advance(1000)
            await store.recordAuditEvent(event())
        }

        expect(await store.listAuditEvents({ orgId, limit: 2 })).toHaveLength(2)
    })

    it('finds an event by its id, in any case, and nothing for one that never was', async () => {
        const made = event({ action: 'run.approved' })
        await store.recordAuditEvent(made)

        expect(await store.getAuditEvent(made.id)).toMatchObject({ id: made.id, action: 'run.approved' })
        expect(await store.getAuditEvent(made.id.toUpperCase())).toMatchObject({ id: made.id })
        expect(await store.getAuditEvent(ids.next())).toBeUndefined()
        expect(await store.getAuditEvent('not-a-uuid')).toBeUndefined()
    })

    it('filters an actor by kind and id, matching a UUID in any case', async () => {
        const user = ids.next()
        const token = ids.next()
        const userRow = event({ actorType: 'user', actorId: user })
        const tokenRow = event({ actorType: 'token', actorId: token })
        const systemRow = event({ actorType: 'system', actorId: 'system' })
        for (const each of [userRow, tokenRow, systemRow]) await store.recordAuditEvent(each)

        const list = (query: Partial<Parameters<typeof store.listAuditEvents>[0]>) =>
            store.listAuditEvents({ orgId, limit: 10, ...query })

        expect(idsOf(await list({ actorId: user.toUpperCase() }))).toEqual([userRow.id])
        expect(idsOf(await list({ actorType: 'user', actorId: user }))).toEqual([userRow.id])
        expect(idsOf(await list({ actorType: 'token', actorId: user }))).toEqual([])
        expect(idsOf(await list({ actorType: 'token', actorId: token }))).toEqual([tokenRow.id])
        expect(idsOf(await list({ actorType: 'system', actorId: 'system' }))).toEqual([systemRow.id])
    })

    it('names a full page of a hundred ids in every kind within the D1 limits', async () => {
        const user = ids.next()
        const at = clock.now().toISOString()
        await execute(sql`INSERT INTO auth_user (id, name, email, created_at, updated_at)
            VALUES (${user}, 'Alice', ${`${user}@acme.test`}, ${at}, ${at})`)
        const project = ids.next()
        await store.createProject({ id: project, orgId, slug: 'web', name: 'Web', now: clock.now() })
        const connection = ids.next()
        await store.createConnection({
            id: connection,
            orgId,
            kind: 'github',
            name: 'GitHub',
            config: {},
            connectorVersion: '1',
            createdBy: user,
            now: clock.now(),
            secrets: []
        })
        const token = ids.next()
        await store.createApiToken({
            id: token,
            orgId,
            kind: 'ci',
            projectId: project,
            userId: null,
            name: 'Pipeline',
            prefix: 'grant_ci_abcd',
            last4: 'abcd',
            scopes: ['release.create'],
            source: 'manual',
            expiresAt: new Date(clock.now().getTime() + 60_000),
            createdBy: user,
            createdAt: clock.now(),
            hash: `hash-${token}`
        })

        const hundred = (first: string) => [first, ...Array.from({ length: 99 }, () => ids.next())]
        const names = await store.listAuditNames(
            { orgId },
            {
                user: hundred(user),
                project: hundred(project),
                connection: hundred(connection),
                token: hundred(token),
                run: hundred(ids.next()),
                release: hundred(ids.next()),
                config_revision: hundred(ids.next()),
                organization: hundred(orgId)
            }
        )

        expect(names).toHaveLength(5)
        expect(names).toEqual(
            expect.arrayContaining([
                { kind: 'user', id: user, name: 'Alice', slug: null },
                { kind: 'project', id: project, name: 'Web', slug: 'web' },
                { kind: 'connection', id: connection, name: 'GitHub', slug: null },
                { kind: 'token', id: token, name: 'Pipeline', slug: null },
                { kind: 'organization', id: orgId, name: 'Acme', slug: null }
            ])
        )
        expect(names.map((row) => `${row.kind}:${row.id}`)).not.toContain(`user:${ids.next()}`)
        for (const row of names) expect(row.name).not.toBeNull()
    })

    it('records an event once: the same id twice is refused', async () => {
        const made = event()
        await store.recordAuditEvent(made)
        await expect(refusal(store.recordAuditEvent(made))).rejects.toThrow(
            /audit_event is append-only|audit_event_org_seq|UNIQUE/i
        )
        expect(await store.listAuditEvents({ orgId, limit: 10 })).toHaveLength(1)
    })
})
