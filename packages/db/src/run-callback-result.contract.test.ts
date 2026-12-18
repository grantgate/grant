// SPDX-License-Identifier: Apache-2.0

import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import { createPgStore, type PgDb } from './pg-store.ts'
import {
    CallbackResultBusyError,
    type EvaluatedCallbackResult,
    isCallbackResultBusy
} from './run-callback-result.ts'
import type { SqliteDb } from './sqlite-store.ts'
import type { GuardedCallbackResultStore, Store } from './store.ts'

const hash = 'a'.repeat(64)

describe.each(harnesses)('callback result commit on %s', (dialect, make) => {
    let harness: Harness
    let store: GuardedCallbackResultStore & Store

    beforeEach(async () => {
        harness = make()
        store = (await harness.open()) as GuardedCallbackResultStore & Store
    })
    afterEach(async () => {
        await store?.close()
        await harness?.dispose()
    })

    async function write(statement: ReturnType<typeof sql>) {
        if (dialect === 'postgres') await (store.authDatabase.db as PgDb).execute(statement)
        else await (store.authDatabase.db as SqliteDb).run(statement)
    }

    async function prepare(
        expiresAt = new Date(Date.now() + 60_000),
        from: EvaluatedCallbackResult['from'] = 'running',
        errorCode = 'correlation_timeout',
        now = clock.now()
    ): Promise<EvaluatedCallbackResult> {
        const runId = ids.next()
        const orgId = ids.next()
        const projectId = ids.next()
        const releaseId = ids.next()
        const stamp = now.toISOString()
        await write(sql`INSERT INTO project (id, org_id, slug, name, created_at, updated_at)
            VALUES (${projectId}, ${orgId}, ${projectId}, 'Fixture project', ${stamp}, ${stamp})`)
        const configRevisionId = ids.next()
        await write(sql`INSERT INTO release (id, org_id, project_id, release_type_id, tag, version, version_sort,
                status, source, config_revision_id, announced_by, created_at, updated_at)
                VALUES (${releaseId}, ${orgId}, ${projectId}, 'web', 'v1', '{}', 'v1',
                    'ready', 'api', ${configRevisionId}, 'test-user', ${stamp}, ${stamp})`)
        expect(
            await store.createRun({
                id: runId,
                orgId,
                projectId,
                actionId: 'publish',
                releaseId,
                environmentId: null,
                lockKey: null,
                envKey: null,
                envExclusive: false,
                status: 'queued',
                actorId: 'test-user',
                source: 'web',
                now
            })
        ).toMatchObject({ created: true })
        expect(
            await store.transition({
                id: runId,
                from: ['queued'],
                to: from,
                now,
                patch: {
                    callbackTokenHash: hash,
                    callbackTokenExpiresAt: expiresAt,
                    dispatchUncertain: true,
                    nextReconcileAt: new Date(now.getTime() + 1000),
                    result: { error: { code: errorCode, message: 'Fixture result' } }
                }
            })
        ).toBe(true)
        const stored = await store.getRunDetail(runId)
        expect(stored).toMatchObject({
            orgId,
            projectId,
            releaseId,
            version: 2,
            guardedCallbackDeadline: expiresAt
        })
        if (!stored?.guardedCallbackDeadline || !stored.callbackTokenHash) {
            throw new Error('test run has no guarded deadline')
        }
        return {
            runId: stored.id,
            orgId: stored.orgId,
            projectId: stored.projectId,
            releaseId: stored.releaseId,
            version: stored.version,
            from,
            to: 'succeeded',
            hash: stored.callbackTokenHash,
            expiresAt: stored.guardedCallbackDeadline
        }
    }

    async function unchanged(input: EvaluatedCallbackResult) {
        expect(await store.getRun(input.runId)).toMatchObject({
            status: input.from,
            version: input.version
        })
        expect(await store.listRunEvents(input.runId)).toEqual([])
        expect(await store.listJobs()).toEqual([])
    }

    it('binds the result and audit event to the current run, hash, version and deadline', async () => {
        const input = await prepare()
        for (const mismatch of [
            { orgId: ids.next() },
            { projectId: ids.next() },
            { releaseId: ids.next() },
            { runId: ids.next() },
            { version: input.version - 1 },
            { hash: hash.toUpperCase() },
            { hash: 'b'.repeat(64) },
            { expiresAt: new Date(input.expiresAt.getTime() + 1) },
            { expiresAt: new Date(NaN) },
            { from: 'queued' as const }
        ]) {
            expect(await store.commitCallbackResult({ ...input, ...mismatch })).toBe(false)
        }
        await unchanged(input)
        const details = { note: 'Completed', links: [{ label: 'Logs', url: 'https://example.test/1' }] }
        const outcomes = await Promise.allSettled([
            store.commitCallbackResult({ ...input, ...details }),
            store.commitCallbackResult({ ...input, ...details })
        ])
        expect(outcomes.filter((outcome) => outcome.status === 'fulfilled' && outcome.value)).toHaveLength(1)
        for (const outcome of outcomes) {
            if (outcome.status === 'rejected') {
                expect(dialect).toBe('postgres')
                expect(outcome.reason).toBeInstanceOf(CallbackResultBusyError)
            }
        }
        const run = await store.getRunDetail(input.runId)
        expect(run).toMatchObject({
            status: 'succeeded',
            version: 3,
            callbackTokenHash: hash,
            callbackTokenExpiresAt: input.expiresAt,
            dispatchUncertain: false,
            nextReconcileAt: null,
            result: { conclusion: 'succeeded', ...details },
            startedAt: run?.finishedAt,
            updatedAt: run?.finishedAt
        })
        expect(run?.finishedAt?.getTime()).toBeLessThan(input.expiresAt.getTime())
        expect(await store.listRunEvents(input.runId)).toMatchObject([
            {
                type: 'status_changed',
                actor: 'run_token',
                fromStatus: 'running',
                toStatus: 'succeeded',
                createdAt: expect.any(Date),
                payload: { source: 'callback', ...details }
            }
        ])
        expect(await store.listJobs()).toEqual([])
    })

    it('does not count a historical matching audit as a duplicate write', async () => {
        const input = await prepare()
        await store.appendRunEvent(
            input.runId,
            {
                type: 'status_changed',
                fromStatus: 'running',
                toStatus: 'succeeded',
                actor: 'run_token'
            },
            clock.now()
        )
        expect(await store.commitCallbackResult(input)).toBe(true)
        expect(await store.listRunEvents(input.runId)).toHaveLength(2)
    })

    it('uses the database sample for audit even when the run timestamp is ahead', async () => {
        const deadline = new Date(Date.now() + 60_000)
        const future = new Date(deadline.getTime() + 60_000)
        const input = await prepare(deadline, 'running', undefined, future)
        expect(await store.commitCallbackResult(input)).toBe(true)
        expect(await store.getRunDetail(input.runId)).toMatchObject({
            finishedAt: future,
            updatedAt: future
        })
        const [audit] = await store.listRunEvents(input.runId)
        expect(audit?.createdAt.getTime()).toBeLessThan(deadline.getTime())
    })

    it('exposes an unsupported deadline separately from the legacy callback reader', async () => {
        const expiresAt = new Date('2030-01-01T12:00:00.123Z')
        const input = await prepare(expiresAt)
        await write(
            sql`UPDATE run SET callback_token_expires_at = ${
                dialect === 'postgres' ? '2030-01-01T12:00:00.123456Z' : '2030-01-01T10:00:00.123-02:00'
            } WHERE id = ${input.runId}`
        )
        expect(await store.getRunDetail(input.runId)).toMatchObject({
            callbackTokenExpiresAt: expiresAt,
            guardedCallbackDeadline: null
        })
        expect(await store.commitCallbackResult(input)).toBe(false)
        await unchanged(input)
    })

    it('bounds the UTF-8 audit payload without discarding the run result', async () => {
        const input = await prepare()
        const note = 'โพสต์'.repeat(1500)
        expect(await store.commitCallbackResult({ ...input, note })).toBe(true)
        expect(await store.getRunDetail(input.runId)).toMatchObject({
            result: { conclusion: 'succeeded', note }
        })
        expect(await store.listRunEvents(input.runId)).toMatchObject([
            { payload: { source: 'callback', detailsOmitted: true } }
        ])
    })

    it('refuses callback details that cannot be stored consistently', async () => {
        const input = await prepare()
        for (const note of ['\u0000', '\uD800']) {
            await expect(store.commitCallbackResult({ ...input, note })).rejects.toThrow('Callback note')
        }
        await expect(store.commitCallbackResult({ ...input, links: new Array(1) })).rejects.toThrow(
            'Callback link'
        )
        await unchanged(input)
    })

    it.runIf(dialect === 'postgres')(
        'rolls back a suppressed result update and reports the consistency failure',
        async () => {
            const input = await prepare()
            await write(sql`CREATE TABLE callback_fixture_counter(value integer NOT NULL)`)
            await write(sql`CREATE FUNCTION refuse_callback_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN INSERT INTO callback_fixture_counter VALUES (1); RETURN NULL; END $$`)
            await write(sql`CREATE TRIGGER refuse_callback_fixture BEFORE UPDATE ON run
                FOR EACH ROW EXECUTE FUNCTION refuse_callback_fixture()`)
            await expect(store.commitCallbackResult(input)).rejects.toThrow(
                'Could not commit the callback result'
            )
            await unchanged(input)
            const count = await (store.authDatabase.db as PgDb).execute<{ count: string }>(sql`
                SELECT count(*)::text AS count FROM callback_fixture_counter`)
            expect(count.rows[0]?.count).toBe('0')
        }
    )

    it('does not record a result for a release moved outside the run scope', async () => {
        const input = await prepare()
        await write(sql`UPDATE release SET org_id = ${ids.next()} WHERE id = ${input.releaseId}`)
        expect(await store.commitCallbackResult(input)).toBe(false)
        await unchanged(input)
    })

    it('refuses a credential after the project moves or disappears', async () => {
        const input = await prepare()
        await write(sql`UPDATE project SET org_id = ${ids.next()} WHERE id = ${input.projectId}`)
        expect(await store.commitCallbackResult(input)).toBe(false)
        await unchanged(input)
        await write(sql`DELETE FROM project WHERE id = ${input.projectId}`)
        expect(await store.commitCallbackResult(input)).toBe(false)
        await unchanged(input)
    })

    it('refuses an expired deadline using the database clock', async () => {
        const input = await prepare(
            new Date('2000-01-02T00:00:00.000Z'),
            'running',
            undefined,
            new Date('2000-01-01T00:00:00.000Z')
        )
        expect(await store.commitCallbackResult(input)).toBe(false)
        await unchanged(input)
    })

    it('allows only the supported late results', async () => {
        const refused = await prepare(undefined, 'dispatch_failed', 'not_found')
        expect(await store.commitCallbackResult(refused)).toBe(false)
        await unchanged(refused)
        const timedOut = await prepare(undefined, 'timed_out')
        expect(await store.commitCallbackResult({ ...timedOut, to: 'cancelled' })).toBe(false)
        await unchanged(timedOut)
        const lost = await prepare(undefined, 'dispatch_failed')
        const firstFinish = new Date(timedOut.expiresAt.getTime() + 1000)
        await write(
            sql`UPDATE run SET finished_at = ${firstFinish.toISOString()} WHERE id = ${timedOut.runId}`
        )
        for (const input of [timedOut, lost]) {
            expect(await store.commitCallbackResult(input)).toBe(true)
            expect(await store.listRunEvents(input.runId)).toMatchObject([
                {
                    type: 'late_update',
                    fromStatus: input.from,
                    toStatus: 'succeeded'
                }
            ])
        }
        expect(await store.getRunDetail(timedOut.runId)).toMatchObject({ finishedAt: firstFinish })
    })

    it.runIf(dialect !== 'postgres')('refuses unsupported triggers before any tentative write', async () => {
        const input = await prepare()
        const db = store.authDatabase.db as SqliteDb
        await db.run(sql`CREATE TABLE callback_fixture_counter(value INTEGER NOT NULL)`)
        for (const trigger of [
            sql`CREATE TRIGGER alter_callback BEFORE UPDATE ON run BEGIN
                    INSERT INTO callback_fixture_counter VALUES (1); SELECT RAISE(IGNORE); END`,
            sql`CREATE TRIGGER alter_callback BEFORE INSERT ON run_event BEGIN SELECT RAISE(IGNORE); END`,
            sql`CREATE TRIGGER alter_callback AFTER INSERT ON run_event BEGIN DELETE FROM run_event WHERE id = NEW.id; END`,
            sql`CREATE TRIGGER alter_callback AFTER INSERT ON run_event BEGIN
                    INSERT INTO run_event (org_id, run_id, type, from_status, to_status, payload, actor, created_at)
                    VALUES (NEW.org_id, NEW.run_id, NEW.type, NEW.from_status, NEW.to_status, NEW.payload, NEW.actor, NEW.created_at);
                END`
        ]) {
            await db.run(trigger)
            try {
                await expect(store.commitCallbackResult(input)).rejects.toThrow(
                    'a trigger on run or run_event is not supported'
                )
                expect(await db.all(sql`SELECT value FROM callback_fixture_counter`)).toEqual([])
                await unchanged(input)
            } finally {
                await db.run(sql`DROP TRIGGER alter_callback`)
            }
        }
        if (dialect === 'sqlite') {
            // A temporary trigger lives in sqlite_temp_schema, outside the main schema listing.
            // D1 does not authorise temporary objects, so only the embedded database can hold one.
            await db.run(sql`CREATE TEMP TABLE callback_fixture_temp(value INTEGER NOT NULL)`)
            await db.run(sql`CREATE TEMP TRIGGER alter_callback BEFORE UPDATE ON run BEGIN
                INSERT INTO callback_fixture_temp VALUES (1); SELECT RAISE(IGNORE); END`)
            await expect(store.commitCallbackResult(input)).rejects.toThrow(
                'a trigger on run or run_event is not supported'
            )
            expect(await db.all(sql`SELECT value FROM callback_fixture_temp`)).toEqual([])
            await unchanged(input)
            await db.run(sql`DROP TRIGGER alter_callback`)
        }
        expect(await store.commitCallbackResult(input)).toBe(true)
    })

    it.runIf(dialect !== 'postgres')('rejects duplicate keys in an imported dispatch failure', async () => {
        const input = await prepare(undefined, 'dispatch_failed')
        await write(sql`UPDATE run SET result = '{"error":{"code":"correlation_timeout","code":"not_found"}}'
                WHERE id = ${input.runId}`)
        expect(await store.commitCallbackResult(input)).toBe(false)
        await unchanged(input)
    })

    it.runIf(dialect !== 'postgres')(
        'raises without committing when the final clock sample reaches the deadline',
        async () => {
            const now = new Date('2000-01-01T00:00:00.000Z')
            const input = await prepare(new Date(now.getTime() + 5000), 'running', undefined, now)
            // Both drivers prepare every statement through the session, after the SQL is compiled to text.
            const session = (store.authDatabase.db as SqliteDb)._.session as unknown as {
                prepareQuery: (query: { sql: string }, ...rest: unknown[]) => unknown
            }
            const prepareQuery = session.prepareQuery
            const sample = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"
            let samples = 0
            session.prepareQuery = (query, ...rest) => {
                // Every reference within one statement shares that statement's sample.
                const instant = query.sql.includes(sample) && samples++ === 0 ? now : input.expiresAt
                return prepareQuery.call(
                    session,
                    {
                        ...query,
                        sql: query.sql.replaceAll(
                            sample,
                            () => `strftime('%Y-%m-%dT%H:%M:%fZ', '${instant.toISOString()}')`
                        )
                    },
                    ...rest
                )
            }
            try {
                await expect(store.commitCallbackResult(input)).rejects.toThrow(
                    'Could not commit the callback result. Read the current run before retrying.'
                )
                expect(samples).toBe(2)
                await unchanged(input)
            } finally {
                session.prepareQuery = prepareQuery
            }
            // Nothing was written, and the retry is now refused by the database clock.
            expect(await store.commitCallbackResult(input)).toBe(false)
        }
    )

    it.runIf(dialect === 'postgres')(
        'refuses contention on the project advisory lock without writing',
        async () => {
            const input = await prepare()
            const client = await (store.authDatabase.db as PgDb).$client.connect()
            try {
                await client.query('BEGIN')
                await client.query(
                    "SELECT pg_advisory_xact_lock(hashtextextended('run:' || $1::uuid::text, 0))",
                    [input.projectId]
                )
                await expect(store.commitCallbackResult(input)).rejects.toBeInstanceOf(
                    CallbackResultBusyError
                )
                await unchanged(input)
            } finally {
                try {
                    await client.query('ROLLBACK')
                } finally {
                    client.release(true)
                }
            }
            expect(await store.commitCallbackResult(input)).toBe(true)
        }
    )

    it.runIf(dialect === 'postgres')(
        'rolls back result and event if the final sample reaches the deadline',
        async () => {
            const now = new Date('2000-01-01T00:00:00.000Z')
            const input = await prepare(new Date(now.getTime() + 5000), 'running', undefined, now)
            const client = await (store.authDatabase.db as PgDb).$client.connect()
            try {
                let samples = 0
                const guardedClient = new Proxy(client, {
                    get(target, key) {
                        if (key !== 'query') return Reflect.get(target, key)
                        return new Proxy(target.query, {
                            apply(query, _receiver, args) {
                                const config = args[0]
                                if (config && typeof config.text === 'string') {
                                    args[0] = {
                                        ...config,
                                        text: config.text.replaceAll(
                                            'pg_catalog.clock_timestamp()',
                                            () =>
                                                `pg_catalog.to_timestamp(${now.getTime() / 1000 + ++samples})`
                                        )
                                    }
                                }
                                return Reflect.apply(query, target, args)
                            }
                        })
                    }
                })
                const guarded = createPgStore(drizzle({ client: guardedClient }) as unknown as PgDb)
                expect(await guarded.commitCallbackResult(input)).toBe(false)
                expect(samples).toBe(5)
                await unchanged(input)
            } finally {
                client.release(true)
            }
        }
    )
})

it('recognizes PostgreSQL contention without treating ordinary failures as busy', () => {
    expect(isCallbackResultBusy(new Error('query failed', { cause: { code: '55P03' } }))).toBe(true)
    expect(isCallbackResultBusy({ code: '40P01' })).toBe(true)
    expect(isCallbackResultBusy({ code: '57014' })).toBe(true)
    expect(isCallbackResultBusy({ code: '23514' })).toBe(false)
})
