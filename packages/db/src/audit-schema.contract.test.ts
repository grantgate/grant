// SPDX-License-Identifier: Apache-2.0
// The audit_event table and its append-only triggers, on every engine the harness has.

import { getTableColumns, type SQL, sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import type { PgDb } from './pg-store.ts'
import { AUDIT_ACTOR_TYPES } from './schema/shared.ts'
import { auditEvent } from './schema/sqlite.ts'
import type { SqliteDb } from './sqlite-store.ts'
import type { Store } from './store.ts'

/** What a seal writes: every other column is the event itself, which nothing may change. */
const SEAL = ['seq', 'prev_hash', 'hash', 'sealed_at']

interface EventRow {
    id: string
    org_id: string
    seq: number | string | null
    occurred_at: string | Date
    actor_type: string
    actor_id: string
    ip: string | null
    user_agent: string | null
    action: string
    subject_type: string
    subject_id: string
    project_id: string | null
    payload: unknown
    prev_hash: string | null
    hash: string | null
    sealed_at: string | Date | null
}

interface EventValues {
    id?: string
    orgId?: string
    seq?: number | null
    occurredAt?: string
    actorType?: string
    actorId?: string
    ip?: string | null
    userAgent?: string | null
    action?: string
    subjectType?: string
    subjectId?: string
    projectId?: string | null
    payload?: string
    prevHash?: string | null
    hash?: string | null
    sealedAt?: string | null
}

const iso = (value: string | Date) => (typeof value === 'string' ? value : value.toISOString())

/** The database's representation of a row as one: Postgres dates and jsonb become text, bigint a number. */
const normalize = (row: EventRow) => ({
    ...row,
    seq: row.seq === null ? null : Number(row.seq),
    occurred_at: iso(row.occurred_at),
    sealed_at: row.sealed_at === null ? null : iso(row.sealed_at),
    payload: typeof row.payload === 'string' ? row.payload : JSON.stringify(row.payload)
})

describe.each(harnesses)('audit_event migration on %s', (_dialect, make) => {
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
            // Drizzle's outer error reports the SQL. Assert the database's actual reason for refusal.
            if (error instanceof Error && error.cause instanceof Error) throw error.cause
            throw error
        }
    }

    const insert = (values: EventValues = {}) => {
        const event = {
            id: ids.next(),
            orgId,
            seq: null,
            occurredAt: clock.now().toISOString(),
            actorType: 'user',
            actorId: `user:${ids.next()}`,
            ip: null,
            userAgent: null,
            action: 'run.created',
            subjectType: 'run',
            subjectId: ids.next(),
            projectId: null,
            payload: '{}',
            prevHash: null,
            hash: null,
            sealedAt: null,
            ...values
        }

        return execute(sql`INSERT INTO audit_event
            (id, org_id, seq, occurred_at, actor_type, actor_id, ip, user_agent, action, subject_type,
             subject_id, project_id, payload, prev_hash, hash, sealed_at)
            VALUES (${event.id}, ${event.orgId}, ${event.seq}, ${event.occurredAt}, ${event.actorType},
                    ${event.actorId}, ${event.ip}, ${event.userAgent}, ${event.action}, ${event.subjectType},
                    ${event.subjectId}, ${event.projectId}, ${event.payload}, ${event.prevHash}, ${event.hash},
                    ${event.sealedAt})`)
    }

    const read = async (id: string) => {
        const rows = (await execute(sql`SELECT * FROM audit_event WHERE id = ${id}`, true)) as EventRow[]

        return rows.map(normalize)
    }

    const seal = (id: string, values: { seq: number; prevHash: string; hash: string; sealedAt: string }) =>
        execute(sql`UPDATE audit_event SET seq = ${values.seq}, prev_hash = ${values.prevHash},
            hash = ${values.hash}, sealed_at = ${values.sealedAt} WHERE id = ${id}`)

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

    it('reads back the row it was given, with an empty payload by default', async () => {
        const id = ids.next()
        const at = clock.now().toISOString()
        const subject = ids.next()
        const project = ids.next()
        await execute(sql`INSERT INTO audit_event
            (id, org_id, occurred_at, actor_type, actor_id, ip, user_agent, action, subject_type, subject_id,
             project_id)
            VALUES (${id}, ${orgId}, ${at}, 'user', 'user:alex', '203.0.113.7', 'Grant/1.0',
                    'run.created', 'run', ${subject}, ${project})`)
        expect(await read(id)).toEqual([
            {
                id,
                org_id: orgId,
                seq: null,
                occurred_at: at,
                actor_type: 'user',
                actor_id: 'user:alex',
                ip: '203.0.113.7',
                user_agent: 'Grant/1.0',
                action: 'run.created',
                subject_type: 'run',
                subject_id: subject,
                project_id: project,
                payload: '{}',
                prev_hash: null,
                hash: null,
                sealed_at: null
            }
        ])
    })

    it('keeps a project id that names no project: the record outlives the project', async () => {
        const id = ids.next()
        const project = ids.next()
        await insert({ id, projectId: project })
        expect((await read(id))[0]?.project_id).toBe(project)
    })

    it.each(AUDIT_ACTOR_TYPES)('records an actor of type %s', async (actorType) => {
        const id = ids.next()
        await insert({ id, actorType })
        expect((await read(id))[0]?.actor_type).toBe(actorType)
    })

    it('rejects an actor type outside the list', async () => {
        await expect(insert({ actorType: 'robot' })).rejects.toThrow(/audit_event_actor_type_check/i)
    })

    it('rejects a payload that is not JSON', async () => {
        await expect(insert({ payload: 'not json' })).rejects.toThrow(
            /audit_event_payload_json|invalid input syntax for type json/i
        )
    })

    it.each([
        ['no id', { id: null }],
        ['an id that is no UUID', { id: 'event-1' }],
        ['a project id that is no UUID', { projectId: 'web' }],
        ['a time that is no time', { occurredAt: 'some day' }],
        [
            'a sequence number that is no number',
            { seq: 'one', prevHash: '00', hash: 'ab', sealedAt: '2026-12-07T00:00:00.000Z' }
        ],
        ['a seal time that is no time', { seq: 1, prevHash: '00', hash: 'ab', sealedAt: 'later' }]
    ] as const)('rejects an event with %s', async (_case, values) => {
        await expect(insert(values as unknown as EventValues)).rejects.toThrow(
            /audit_event_(id|project_id|seq|occurred_at|sealed_at)_|not-null|invalid input syntax/i
        )
    })

    it('never keeps a time finer than a position in a list holds', async () => {
        const id = ids.next()
        const finer = insert({ id, occurredAt: '2026-12-07T00:00:00.123456Z' })
        if (_dialect === 'postgres') {
            await finer
            expect((await read(id))[0]?.occurred_at).toBe('2026-12-07T00:00:00.123Z')
        } else {
            await expect(finer).rejects.toThrow(/audit_event_occurred_at_check/i)
        }
    })

    it('refuses a second event with an id that is there', async () => {
        const id = ids.next()
        await insert({ id })
        await expect(insert({ id, action: 'run.deleted' })).rejects.toThrow(
            /audit_event is append-only|audit_event_pkey/i
        )
        expect((await read(id))[0]?.action).toBe('run.created')
    })

    it.each([
        ['only the sequence number', { seq: 1 }],
        ['only the hash', { hash: 'ab' }],
        ['everything but the seal time', { seq: 2, prevHash: '00', hash: 'ab' }],
        ['a seal time without a hash', { sealedAt: '2026-12-07T00:00:00.000Z' }]
    ] as const)('rejects a row sealed with %s', async (_case, values) => {
        await expect(insert(values)).rejects.toThrow(/audit_event_seal_check/i)
    })

    it('rejects a second event with the same sequence number in one organization', async () => {
        const at = clock.now().toISOString()
        const sealed = { seq: 1, prevHash: '00', hash: 'ab', sealedAt: at }
        await insert({ id: ids.next(), ...sealed })
        await expect(insert({ id: ids.next(), ...sealed })).rejects.toThrow(
            /audit_event is append-only|audit_event_org_seq|UNIQUE/i
        )
    })

    it('refuses to seal a second row with a sequence number that is taken', async () => {
        const at = clock.now().toISOString()
        const first = ids.next()
        const second = ids.next()
        await insert({ id: first })
        await insert({ id: second })
        await seal(first, { seq: 2, prevHash: '00', hash: 'ab', sealedAt: at })
        await expect(seal(second, { seq: 2, prevHash: 'ab', hash: 'cd', sealedAt: at })).rejects.toThrow(
            /audit_event is append-only|audit_event_org_seq|UNIQUE/i
        )
        expect((await read(second))[0]).toMatchObject({ seq: null, hash: null })
    })

    it('rejects an event of an organization that does not exist', async () => {
        await expect(insert({ orgId: ids.next() })).rejects.toThrow(/foreign key/i)
    })

    it('seals an unsealed row once, and then refuses every change to it', async () => {
        const id = ids.next()
        const at = clock.now().toISOString()
        await insert({ id })
        const sealed = { seq: 3, prevHash: '00', hash: 'ab', sealedAt: at }
        await seal(id, sealed)
        expect((await read(id))[0]).toMatchObject({
            seq: 3,
            prev_hash: '00',
            hash: 'ab',
            sealed_at: at
        })
        for (const statement of [
            sql`UPDATE audit_event SET action = 'run.deleted' WHERE id = ${id}`,
            sql`UPDATE audit_event SET payload = '{"why":"later"}' WHERE id = ${id}`,
            sql`UPDATE audit_event SET sealed_at = ${at} WHERE id = ${id}`,
            sql`UPDATE audit_event
                SET seq = 4, prev_hash = 'ab', hash = 'cd', sealed_at = ${at} WHERE id = ${id}`
        ]) {
            await expect(execute(statement)).rejects.toThrow(
                /audit_event is append-only: a sealed row cannot be changed/i
            )
        }
    })

    const changes = [
        ['id', (id: string) => sql`UPDATE audit_event SET id = ${ids.next()} WHERE id = ${id}`],
        ['org_id', (id: string) => sql`UPDATE audit_event SET org_id = ${ids.next()} WHERE id = ${id}`],
        [
            'occurred_at',
            (id: string) =>
                sql`UPDATE audit_event SET occurred_at = ${'2026-12-08T00:00:00.000Z'} WHERE id = ${id}`
        ],
        ['actor_type', (id: string) => sql`UPDATE audit_event SET actor_type = 'agent' WHERE id = ${id}`],
        ['actor_id', (id: string) => sql`UPDATE audit_event SET actor_id = 'user:mallory' WHERE id = ${id}`],
        ['ip', (id: string) => sql`UPDATE audit_event SET ip = '198.51.100.9' WHERE id = ${id}`],
        ['user_agent', (id: string) => sql`UPDATE audit_event SET user_agent = 'Other/2' WHERE id = ${id}`],
        ['action', (id: string) => sql`UPDATE audit_event SET action = 'run.deleted' WHERE id = ${id}`],
        [
            'subject_type',
            (id: string) => sql`UPDATE audit_event SET subject_type = 'release' WHERE id = ${id}`
        ],
        [
            'subject_id',
            (id: string) => sql`UPDATE audit_event SET subject_id = ${ids.next()} WHERE id = ${id}`
        ],
        ['project_id', (id: string) => sql`UPDATE audit_event SET project_id = NULL WHERE id = ${id}`],
        ['payload', (id: string) => sql`UPDATE audit_event SET payload = '{"why":"later"}' WHERE id = ${id}`]
    ] as const

    it('has a change to refuse for every column that is not of the seal', () => {
        const columns = Object.values(getTableColumns(auditEvent)).map((column) => column.name)
        expect(changes.map(([column]) => column).sort()).toEqual(
            columns.filter((column) => !SEAL.includes(column)).sort()
        )
    })

    it.each(changes)('refuses to change the %s of an unsealed row', async (_column, change) => {
        const id = ids.next()
        await insert({ id, ip: '203.0.113.7', projectId: ids.next(), userAgent: 'Grant/1.0' })
        await expect(execute(change(id))).rejects.toThrow(
            /audit_event is append-only: an unsealed row may only be sealed/i
        )
        expect((await read(id))[0]).toMatchObject({
            action: 'run.created',
            actor_type: 'user',
            ip: '203.0.113.7',
            payload: '{}',
            user_agent: 'Grant/1.0'
        })
    })

    it('refuses a partial seal of an unsealed row', async () => {
        const id = ids.next()
        await insert({ id })
        await expect(execute(sql`UPDATE audit_event SET seq = 5 WHERE id = ${id}`)).rejects.toThrow(
            /audit_event_seal_check/i
        )
        await expect(
            execute(sql`UPDATE audit_event SET seq = 5, prev_hash = '00', hash = 'ab' WHERE id = ${id}`)
        ).rejects.toThrow(/audit_event_seal_check/i)
    })

    it('refuses to change any row: DELETE is only allowed when the organization itself goes', async () => {
        const id = ids.next()
        const sealedId = ids.next()
        const at = clock.now().toISOString()
        await insert({ id })
        await insert({ id: sealedId, seq: 2, prevHash: '00', hash: 'ab', sealedAt: at })
        await expect(execute(sql`DELETE FROM audit_event WHERE id = ${id}`)).rejects.toThrow(
            /audit_event is append-only: only deleting its organization deletes an event/i
        )
        await expect(execute(sql`DELETE FROM audit_event WHERE org_id = ${orgId}`)).rejects.toThrow(
            /audit_event is append-only/i
        )
        expect(await execute(sql`SELECT id FROM audit_event WHERE org_id = ${orgId}`, true)).toHaveLength(2)
        await execute(sql`DELETE FROM auth_organization WHERE id = ${orgId}`)
        expect(await execute(sql`SELECT id FROM audit_event WHERE org_id = ${orgId}`, true)).toEqual([])
    })

    it('refuses an upsert that would change a row that is already there', async () => {
        const id = ids.next()
        const at = clock.now().toISOString()
        await insert({ id, seq: 7, prevHash: '00', hash: 'ab', sealedAt: at })
        await expect(
            execute(sql`INSERT INTO audit_event
                (id, org_id, occurred_at, actor_type, actor_id, action, subject_type, subject_id, payload)
                VALUES (${id}, ${orgId}, ${at}, 'system', 'system:sealer', 'run.created', 'run',
                        ${ids.next()}, '{"why":"later"}')
                ON CONFLICT (id) DO UPDATE SET payload = excluded.payload`)
        ).rejects.toThrow(/audit_event is append-only/i)
        expect((await read(id))[0]?.payload).toBe('{}')
    })

    it.skipIf(_dialect === 'postgres')(
        'refuses INSERT OR REPLACE on an id or a sequence number that is already there',
        async () => {
            const id = ids.next()
            const at = clock.now().toISOString()
            const seq = 9
            await insert({ id, seq, prevHash: '00', hash: 'ab', sealedAt: at })
            const replace = (target: string, sequence: number | null) =>
                execute(sql`INSERT OR REPLACE INTO audit_event
                    (id, org_id, seq, occurred_at, actor_type, actor_id, action, subject_type, subject_id,
                     payload)
                    VALUES (${target}, ${orgId}, ${sequence}, ${at}, 'system', 'system:sealer',
                            'run.created', 'run', ${ids.next()}, '{"why":"later"}')`)
            await expect(replace(id, null)).rejects.toThrow(
                /audit_event is append-only: a row with this id or sequence number is already there/i
            )
            await expect(replace(ids.next(), seq)).rejects.toThrow(
                /audit_event is append-only: a row with this id or sequence number is already there/i
            )
            expect((await read(id))[0]).toMatchObject({
                seq: 9,
                prev_hash: '00',
                hash: 'ab',
                payload: '{}'
            })
        }
    )

    it.skipIf(_dialect === 'postgres')(
        'refuses UPDATE OR REPLACE that would remove a sealed row for its sequence number',
        async () => {
            const at = clock.now().toISOString()
            const sealedId = ids.next()
            const unsealedId = ids.next()
            await insert({ id: unsealedId })
            await insert({ id: sealedId, seq: 2, prevHash: '00', hash: 'ab', sealedAt: at })
            await expect(
                execute(sql`UPDATE OR REPLACE audit_event
                    SET seq = 2, prev_hash = 'ab', hash = 'cd', sealed_at = ${at} WHERE id = ${unsealedId}`)
            ).rejects.toThrow(/audit_event is append-only: a row with this sequence number is already there/i)
            expect((await read(sealedId))[0]).toMatchObject({ hash: 'ab' })
            expect((await read(unsealedId))[0]).toMatchObject({ seq: null, hash: null })
        }
    )

    it.skipIf(_dialect !== 'postgres')('refuses TRUNCATE', async () => {
        await insert()
        await expect(execute(sql`TRUNCATE TABLE audit_event`)).rejects.toThrow(
            /audit_event is append-only: it cannot be truncated/i
        )
        // Nor by way of the organizations, whose rows would go without a DELETE.
        await expect(execute(sql`TRUNCATE TABLE auth_organization CASCADE`)).rejects.toThrow(
            /audit_event is append-only: it cannot be truncated/i
        )
    })
})
