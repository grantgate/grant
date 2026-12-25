// SPDX-License-Identifier: Apache-2.0

import type { RunEventType, RunStatus } from '@grantgate/config-model'
import { EVENTS_GRACE_MS } from '@grantgate/core'
import Database from 'better-sqlite3'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import { createPgStore, type PgDb } from './pg-store.ts'
import {
    CallbackResultBusyError,
    type EvaluatedCallbackResult,
    isPgWriteBusy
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
        vi.useRealTimers()
        await store?.close()
        await harness?.dispose()
    })

    async function write(statement: ReturnType<typeof sql>) {
        if (dialect === 'postgres') await (store.authDatabase.db as PgDb).execute(statement)
        else await (store.authDatabase.db as SqliteDb).run(statement)
    }

    /** The database's time, asked for directly. */
    async function databaseSays() {
        const { db } = store.authDatabase
        const rows =
            dialect === 'postgres'
                ? (
                      await (db as PgDb).execute<{ at: string }>(sql`
                          SELECT to_char(pg_catalog.clock_timestamp() AT TIME ZONE 'UTC',
                              'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`)
                  ).rows
                : await (db as SqliteDb).all<{ at: string }>(
                      sql`SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS at`
                  )
        return Date.parse(rows[0]?.at ?? '')
    }

    it('tells the database’s current time, sampled anew on each call', async () => {
        // An app server six hours ahead: its own clock must not be the answer.
        vi.setSystemTime(Date.now() + 6 * 3600_000)
        const before = await databaseSays()
        const first = (await store.databaseTime()).getTime()

        expect(first).toBeGreaterThanOrEqual(before)
        expect(first).toBeLessThanOrEqual(await databaseSays())
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect((await store.databaseTime()).getTime()).toBeGreaterThan(first)
    })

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

    /** A queued run that was sent and may or may not have started, with what a lookup left on it. */
    async function uncertain(expiresAt = new Date(Date.now() + 60_000)) {
        const { from, to, ...evidence } = await prepare(expiresAt, 'queued')
        const timeoutAt = new Date(expiresAt.getTime() - 1000)
        const executorState = {
            dispatchedAt: clock.now().toISOString(),
            lateLookups: 2,
            correlationError: {}
        }
        expect(
            await store.transition({
                id: evidence.runId,
                from: ['queued'],
                to: 'queued',
                now: clock.now(),
                patch: { executorState, timeoutAt }
            })
        ).toBe(true)
        const input = { ...evidence, version: evidence.version + 1, startedAt: clock.now() }
        return { input, timeoutAt, executorState }
    }

    const links = [{ label: 'Logs', url: 'https://example.test/1' }]

    it('moves a run that a report proved started, once, with its event', async () => {
        const { input, timeoutAt, executorState } = await uncertain()

        const outcomes = await Promise.allSettled([
            store.commitCallbackStart({ ...input, links }),
            store.commitCallbackStart({ ...input, links })
        ])

        expect(outcomes.filter((outcome) => outcome.status === 'fulfilled' && outcome.value)).toHaveLength(1)
        expect(await store.getRunDetail(input.runId)).toMatchObject({
            status: 'running',
            version: input.version + 1,
            dispatchUncertain: false,
            startedAt: input.startedAt,
            nextReconcileAt: timeoutAt,
            finishedAt: null,
            callbackTokenHash: hash
        })
        expect((await store.getRunDetail(input.runId))?.executorState).toEqual({
            dispatchedAt: executorState.dispatchedAt,
            reportedLinks: links
        })
        expect(await store.listRunEvents(input.runId)).toMatchObject([
            {
                type: 'status_changed',
                actor: 'run_token',
                fromStatus: 'queued',
                toStatus: 'running',
                payload: { source: 'callback' }
            }
        ])
        expect(await store.listJobs()).toEqual([])
    })

    it('starts one with no links, keeping the rest of its state', async () => {
        const { input, executorState } = await uncertain()

        expect(await store.commitCallbackStart({ ...input, links: [] })).toBe(true)

        expect((await store.getRunDetail(input.runId))?.executorState).toEqual({
            dispatchedAt: executorState.dispatchedAt
        })
    })

    it('starts nothing that a result write would refuse, or that is not uncertain', async () => {
        const { input } = await uncertain()
        for (const mismatch of [
            { orgId: ids.next() },
            { projectId: ids.next() },
            { releaseId: ids.next() },
            { runId: ids.next() },
            { version: input.version - 1 },
            { hash: 'b'.repeat(64) },
            { expiresAt: new Date(input.expiresAt.getTime() + 1) },
            { startedAt: new Date(NaN) }
        ])
            expect(await store.commitCallbackStart({ ...input, ...mismatch })).toBe(false)
        const lapsed = await uncertain(new Date(Date.now() - 1000))
        expect(await store.commitCallbackStart(lapsed.input)).toBe(false)
        const sure = await uncertain()
        await write(sql`UPDATE run SET dispatch_uncertain = ${dialect === 'postgres' ? false : 0}
            WHERE id = ${sure.input.runId}`)
        expect(await store.commitCallbackStart(sure.input)).toBe(false)
        const moved = await uncertain()
        await write(sql`UPDATE run SET status = 'running' WHERE id = ${moved.input.runId}`)
        expect(await store.commitCallbackStart(moved.input)).toBe(false)
        const given = await uncertain()
        await write(sql`UPDATE release SET project_id = ${ids.next()} WHERE id = ${given.input.releaseId}`)
        expect(await store.commitCallbackStart(given.input)).toBe(false)

        for (const { runId } of [input, lapsed.input, sure.input, given.input]) {
            expect(await store.listRunEvents(runId)).toEqual([])
            expect(await store.getRun(runId)).toMatchObject({ status: 'queued' })
        }
        expect(await store.listRunEvents(moved.input.runId)).toEqual([])
    })

    it('reads the revision a run was admitted with, and none for one never admitted', async () => {
        const { input } = await uncertain()
        expect((await store.getRunDetail(input.runId))?.configRevisionId).toBeNull()
        const revision = ids.next()
        await write(sql`UPDATE run SET config_revision_id = ${revision} WHERE id = ${input.runId}`)
        expect((await store.getRunDetail(input.runId))?.configRevisionId).toBe(revision)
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

    const by = {
        source: 'legacy_shim' as const,
        report: 'r-1',
        takenSince: new Date(0),
        status: 'succeeded' as const,
        title: 'Deployed',
        requestedBy: 'sam'
    }

    it('records a report with no run token as the one who sent it, at each write', async () => {
        const actor = 'system:legacy_shim'
        const { takenSince: _since, ...said } = by
        const ended = await prepare()
        expect(await store.commitCallbackResult({ ...ended, note: 'done', by })).toBe(true)
        expect(await store.listRunEvents(ended.runId)).toMatchObject([
            { type: 'status_changed', actor, payload: { ...said, note: 'done' } }
        ])

        const noted = await prepare()
        expect(await store.appendCallbackEvent({ ...noted, reported: 'succeeded', by })).toBe('added')
        expect((await store.listRunEvents(noted.runId))[0]).toMatchObject({ actor, payload: said })

        const { input } = await uncertain()
        expect(await store.commitCallbackStart({ ...input, by })).toBe(true)
        const [started] = await store.listRunEvents(input.runId)
        // The start says who, and not which report: its note is what takes it.
        expect(started).toMatchObject({ actor })
        expect(started?.payload).toEqual({ source: 'legacy_shim' })
    })

    it('adds a report it has since the time named once, of writers at once too', async () => {
        const input = await prepare()
        const append = (takenSince: Date, report = 'r-1') =>
            store.appendCallbackEvent({ ...input, by: { ...by, takenSince, report } })

        const both = await Promise.allSettled([append(new Date(0)), append(new Date(0))])
        for (const outcome of both) {
            // On PostgreSQL the second can give up waiting for the first, and is sent again.
            if (outcome.status === 'rejected') expect(outcome.reason).toBeInstanceOf(CallbackResultBusyError)
            else expect(outcome.value).toBe('added')
        }
        expect(await append(new Date(0))).toBe('added')
        expect(await logged(input.runId)).toHaveLength(1)
        // Another report, or one taken before the time named, is added.
        expect(await append(new Date(0), 'r-2')).toBe('added')
        expect(await append(new Date(Date.now() + 1000))).toBe('added')
        expect(await logged(input.runId)).toHaveLength(3)
    })

    it('queues the job of a report it notes on a run that has ended, with that write and no other', async () => {
        const input = await prepare()
        const redraw = () => ({
            id: ids.next(),
            orgId: input.orgId,
            type: 'notify.run_card' as const,
            payload: { runId: input.runId, redraw: true },
            runAt: new Date()
        })
        const append = (report: string) =>
            store.appendCallbackEvent({ ...input, by: { ...by, report, redraw: redraw() } })

        expect(await append('r-1')).toBe('added')
        expect(await store.listJobs()).toEqual([])
        expect(await store.commitCallbackResult(input)).toBe(true)
        // A report it has already is not written, so nothing is queued for it.
        expect(await append('r-1')).toBe('added')
        expect(await store.listJobs()).toEqual([])
        expect(await append('r-2')).toBe('added')
        expect(await store.listJobs()).toMatchObject([
            { type: 'notify.run_card', status: 'pending', payload: { runId: input.runId, redraw: true } }
        ])
    })

    it('keeps which report it was and its words when the rest is too long for the audit event', async () => {
        const input = await prepare()
        // As the older release route writes it: the title first.
        const note = `Deployed\n${'🚀'.repeat(3991)}`
        expect(await store.commitCallbackResult({ ...input, note, by })).toBe(true)
        const [audit] = await store.listRunEvents(input.runId)

        expect(audit?.payload).toEqual({
            source: 'legacy_shim',
            report: 'r-1',
            status: 'succeeded',
            title: 'Deployed',
            note: [...note].slice(0, 2000).join(''),
            detailsOmitted: true
        })
        expect(encodeURIComponent(JSON.stringify(audit?.payload)).replace(/%../g, '.').length).toBeLessThan(
            16_000
        )
        expect((await store.getRunDetail(input.runId))?.result?.note).toBe(note)
    })

    it('refuses a reporter whose words cannot be stored', async () => {
        const input = await prepare()
        for (const bad of [{ title: 'a\u0000b' }, { requestedBy: '\ud800' }, { source: 'other' }]) {
            const said = { ...input, by: { ...by, ...bad } as typeof by }
            await expect(store.commitCallbackResult(said)).rejects.toThrow(/reported/)
            await expect(store.appendCallbackEvent(said)).rejects.toThrow(/reported/)
        }
        await unchanged(input)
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
                // The guard is a failing json() call, which SQLite calls SQLITE_ERROR; D1 names no code.
                const code = dialect === 'sqlite' ? ' (SQLITE_ERROR)' : ''
                await expect(store.commitCallbackResult(input)).rejects.toThrow(
                    `Could not commit the callback result${code}. Read the current run before retrying.`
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

    // In WAL another writer stops the first write. Under a rollback journal a reader lets every write through
    // and stops COMMIT, which is the case that must not have committed anything either.
    it.runIf(dialect === 'sqlite').each([
        ['a write', 'wal', 'BEGIN IMMEDIATE'],
        ['COMMIT', 'delete', 'BEGIN; SELECT count(*) FROM run']
    ])('reports another connection blocking %s as busy, writing nothing', async (_at, journal, lock) => {
        const input = await prepare()
        const client = (store.authDatabase.db as unknown as { $client: Database.Database }).$client
        client.pragma(`journal_mode = ${journal}`)
        client.pragma('busy_timeout = 0')
        const holder = new Database(client.name)
        try {
            holder.exec(lock)
            for (const write of [
                () => store.commitCallbackResult(input),
                () => store.appendCallbackEvent(input)
            ]) {
                await expect(write()).rejects.toBeInstanceOf(CallbackResultBusyError)
                expect(client.inTransaction).toBe(false)
            }
            holder.exec('ROLLBACK')
            await unchanged(input)
        } finally {
            holder.close()
        }
        expect(await store.commitCallbackResult(input)).toBe(true)
    })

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

    const logged = async (runId: string) =>
        (await store.listRunEvents(runId)).filter((event) => event.type === 'callback_event')

    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000)

    /** Ends a run behind the store's back, so each stored time is exactly what a test needs. */
    const finish = (runId: string, finishedAt: string | null, updatedAt = finishedAt) =>
        write(sql`UPDATE run SET status = 'succeeded', finished_at = ${finishedAt}, updated_at = ${updatedAt}
            WHERE id = ${runId}`)

    const audit = (
        runId: string,
        at: Date,
        toStatus: RunStatus = 'succeeded',
        type: RunEventType = 'status_changed'
    ) => store.appendRunEvent(runId, { type, toStatus, actor: 'system' }, at)

    /** Runs `call` on a store whose database clock reads `instant`, by rewriting its SQL clock reads. */
    async function atDatabaseTime<T>(
        instant: Date,
        call: (pinned: GuardedCallbackResultStore) => Promise<T>
    ) {
        if (dialect !== 'postgres') {
            const session = (store.authDatabase.db as SqliteDb)._.session as unknown as {
                prepareQuery: (query: { sql: string }, ...rest: unknown[]) => unknown
            }
            const prepareQuery = session.prepareQuery
            const sample = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"
            session.prepareQuery = (query, ...rest) => {
                const pinned = query.sql.replaceAll(sample, () => `'${instant.toISOString()}'`)
                return prepareQuery.call(session, { ...query, sql: pinned }, ...rest)
            }
            try {
                return await call(store)
            } finally {
                session.prepareQuery = prepareQuery
            }
        }
        const client = await (store.authDatabase.db as PgDb).$client.connect()
        try {
            const pinnedClient = new Proxy(client, {
                get(target, key) {
                    if (key !== 'query') return Reflect.get(target, key)
                    return new Proxy(target.query, {
                        apply(query, _receiver, args) {
                            const config = args[0]
                            if (config && typeof config.text === 'string') {
                                const text = config.text.replaceAll(
                                    'pg_catalog.clock_timestamp()',
                                    () => `pg_catalog.to_timestamp(${instant.getTime() / 1000})`
                                )
                                args[0] = { ...config, text }
                            }
                            return Reflect.apply(query, target, args)
                        }
                    })
                }
            })
            return await call(createPgStore(drizzle({ client: pinnedClient }) as unknown as PgDb))
        } finally {
            client.release(true)
        }
    }

    it('adds events to a queued or running run and changes nothing else', async () => {
        const details = { note: 'Building', links: [{ label: 'Logs', url: 'https://example.test/1' }] }
        for (const status of ['queued', 'running'] as const) {
            // Last written long ago: an unfinished run has no grace to run out.
            const input = await prepare(undefined, status, undefined, new Date('2000-01-01T00:00:00.000Z'))
            const before = await store.getRunDetail(input.runId)
            expect(await store.appendCallbackEvent({ ...input, ...details })).toBe('added')
            const events = await logged(input.runId)
            expect(events).toMatchObject([
                { actor: 'run_token', fromStatus: null, toStatus: null, payload: details }
            ])
            // The database clock stamps it, not any time already on the run.
            expect(events[0]?.createdAt.getTime()).toBeGreaterThan(ago(1).getTime())
            expect(events[0]?.createdAt.getTime()).toBeLessThan(input.expiresAt.getTime())
            expect(await store.getRunDetail(input.runId)).toEqual(before)
        }
    })

    it('adds two events of one run at once', async () => {
        const input = await prepare()
        const append = () => store.appendCallbackEvent(input)
        expect(await Promise.all([append(), append()])).toEqual(['added', 'added'])
        expect(await logged(input.runId)).toHaveLength(2)
    })

    it.each([
        ['added', 14, 'its finish time'],
        ['late', 16, 'its finish time'],
        ['added', 14, 'its last update, without a finish time'],
        ['late', 16, 'its last update, without a finish time']
    ])('answers %s %i minutes after a run finished, by %s', async (outcome, minutes, by) => {
        const input = await prepare()
        const at = ago(minutes).toISOString()
        await (by === 'its finish time' ? finish(input.runId, at) : finish(input.runId, null, at))
        expect(await store.appendCallbackEvent(input)).toBe(outcome)
        expect(await logged(input.runId)).toHaveLength(outcome === 'added' ? 1 : 0)
    })

    it('includes the last millisecond of the grace, and excludes the deadline itself', async () => {
        const input = await prepare()
        const finishedAt = ago(EVENTS_GRACE_MS / 60_000)
        await finish(input.runId, finishedAt.toISOString())
        const append = (at: number) =>
            atDatabaseTime(new Date(at), (pinned) => pinned.appendCallbackEvent(input))
        const end = finishedAt.getTime() + EVENTS_GRACE_MS
        expect(await append(end + 1)).toBe('late')
        expect(await append(end)).toBe('added')
        expect(await logged(input.runId)).toMatchObject([{ createdAt: new Date(end) }])
        await finish(input.runId, input.expiresAt.toISOString())
        expect(await append(input.expiresAt.getTime())).toBe('refused')
        expect(await append(input.expiresAt.getTime() - 1)).toBe('added')
    })

    it('measures the grace from the completion sample when the finish time is pushed ahead', async () => {
        const future = new Date(Date.now() + 3600_000)
        const input = await prepare(new Date(Date.now() + 7200_000), 'running', undefined, future)
        expect(await store.commitCallbackResult(input)).toBe(true)
        expect(await store.getRunDetail(input.runId)).toMatchObject({ finishedAt: future })
        const [completion] = await store.listRunEvents(input.runId)
        const end = (completion?.createdAt.getTime() ?? 0) + EVENTS_GRACE_MS
        // A newer completion of another run must not stand in for this one.
        await audit((await prepare()).runId, new Date(end))
        const append = (at: number) =>
            atDatabaseTime(new Date(at), (pinned) => pinned.appendCallbackEvent(input))
        expect(await append(end + 1)).toBe('late')
        expect(await logged(input.runId)).toEqual([])
        expect(await append(end)).toBe('added')
    })

    it('takes the earlier of the finish time and the newest audit event of the current status', async () => {
        const input = await prepare()
        await finish(input.runId, ago(1).toISOString())
        await audit(input.runId, ago(60))
        await audit(input.runId, ago(2), 'succeeded', 'late_update') // The newest one counts.
        await audit(input.runId, ago(60), 'running')
        await audit(input.runId, ago(60), 'succeeded', 'dispatch_attempt')
        expect(await store.appendCallbackEvent(input)).toBe('added')
        await finish(input.runId, ago(16).toISOString())
        expect(await store.appendCallbackEvent(input)).toBe('late')
    })

    /** Ends a run as a cancellation does, behind the store's back and long ago. */
    const cancelled = (runId: string) => {
        const at = ago(600).toISOString()
        return write(sql`UPDATE run SET status = 'cancelled', finished_at = ${at}, updated_at = ${at}
            WHERE id = ${runId}`)
    }
    const reported = async (runId: string) =>
        (await store.listRunEvents(runId)).filter(
            ({ type }) => type === 'callback_event' || type === 'late_update'
        )

    it.each([
        ['a report of progress', {}, 'callback_event', { note: 'Done' }],
        [
            'what finish said',
            { status: 'succeeded' as const },
            'late_update',
            { status: 'succeeded', note: 'Done' }
        ]
    ])(
        'adds %s to a cancelled run however late, when asked to',
        async (_what, afterCancel, type, payload) => {
            const input = await prepare(undefined, 'queued')
            await cancelled(input.runId)
            // Unasked, the grace has long run out.
            expect(await store.appendCallbackEvent(input)).toBe('late')
            const before = await store.getRunDetail(input.runId)
            expect(await store.appendCallbackEvent({ ...input, note: 'Done', afterCancel })).toBe('added')
            expect(await reported(input.runId)).toMatchObject([
                { type, actor: 'run_token', fromStatus: null, toStatus: null }
            ])
            expect((await reported(input.runId))[0]?.payload).toEqual(payload)
            // It stays cancelled: neither the report nor a result changes the run.
            expect(await store.commitCallbackResult(input)).toBe(false)
            expect(await store.getRunDetail(input.runId)).toEqual(before)
        }
    )

    it('keeps what finish reported on a run it does not end', async () => {
        const input = await prepare()

        expect(await store.appendCallbackEvent({ ...input, note: 'Done', reported: 'failed' })).toBe('added')
        expect(await store.appendCallbackEvent({ ...input, reported: 'timed_out' as never })).toBe('refused')

        expect(await reported(input.runId)).toMatchObject([{ type: 'callback_event', actor: 'run_token' }])
        expect((await reported(input.runId))[0]?.payload).toEqual({ status: 'failed', note: 'Done' })
    })

    it('adds nothing as after a cancellation to another run, credential or time', async () => {
        const afterCancel = { status: 'succeeded' as const }
        for (const status of ['queued', 'running', 'succeeded']) {
            const input = await prepare()
            await write(sql`UPDATE run SET status = ${status}, finished_at = ${ago(1).toISOString()}
                WHERE id = ${input.runId}`)
            expect(await store.appendCallbackEvent({ ...input, afterCancel })).toBe('refused')
            expect(await reported(input.runId)).toEqual([])
        }
        const input = await prepare()
        await cancelled(input.runId)
        for (const mismatch of [
            { hash: 'b'.repeat(64) },
            { orgId: ids.next() },
            { afterCancel: { status: 'timed_out' as never } }
        ])
            expect(await store.appendCallbackEvent({ ...input, afterCancel, ...mismatch })).toBe('refused')
        const past = new Date('2000-01-01T00:00:00.000Z')
        const lapsed = await prepare(new Date('2000-01-02T00:00:00.000Z'), 'queued', undefined, past)
        await cancelled(lapsed.runId)
        expect(await store.appendCallbackEvent({ ...lapsed, afterCancel })).toBe('refused')
        expect([...(await reported(input.runId)), ...(await reported(lapsed.runId))]).toEqual([])
    })

    it('refuses, running or long finished, anything but the current credential in its scope', async () => {
        const input = await prepare()
        for (const finished of [false, true]) {
            if (finished) await finish(input.runId, ago(60).toISOString())
            for (const mismatch of [
                { runId: ids.next() },
                { runId: 'not-a-uuid' },
                { orgId: ids.next() },
                { projectId: ids.next() },
                { releaseId: ids.next() },
                { hash: hash.toUpperCase() },
                { hash: 'b'.repeat(64) },
                { expiresAt: new Date(input.expiresAt.getTime() + 1) },
                { expiresAt: new Date(NaN) }
            ]) {
                expect(await store.appendCallbackEvent({ ...input, ...mismatch })).toBe('refused')
            }
        }
        expect(await store.appendCallbackEvent(input)).toBe('late')
        await expect(store.appendCallbackEvent({ ...input, note: '\u0000' })).rejects.toThrow('Callback note')
        expect(await logged(input.runId)).toEqual([])
    })

    it('refuses a run, project or release that moved or is gone', async () => {
        for (const move of [
            (i: EvaluatedCallbackResult) => sql`UPDATE run SET org_id = ${ids.next()} WHERE id = ${i.runId}`,
            (i: EvaluatedCallbackResult) =>
                sql`UPDATE run SET project_id = ${ids.next()} WHERE id = ${i.runId}`,
            (i: EvaluatedCallbackResult) =>
                sql`UPDATE run SET release_id = ${ids.next()} WHERE id = ${i.runId}`,
            (i: EvaluatedCallbackResult) =>
                sql`UPDATE project SET org_id = ${ids.next()} WHERE id = ${i.projectId}`,
            (i: EvaluatedCallbackResult) => sql`DELETE FROM project WHERE id = ${i.projectId}`,
            (i: EvaluatedCallbackResult) =>
                sql`UPDATE release SET org_id = ${ids.next()} WHERE id = ${i.releaseId}`,
            (i: EvaluatedCallbackResult) =>
                sql`UPDATE release SET project_id = ${ids.next()} WHERE id = ${i.releaseId}`,
            (i: EvaluatedCallbackResult) => sql`DELETE FROM release WHERE id = ${i.releaseId}`
        ]) {
            for (const finished of [false, true]) {
                const input = await prepare()
                if (finished) await finish(input.runId, ago(60).toISOString())
                await write(move(input))
                expect(await store.appendCallbackEvent(input)).toBe('refused')
                expect(await logged(input.runId)).toEqual([])
            }
        }
    })

    it('refuses an event once the database clock passes the deadline', async () => {
        const past = new Date('2000-01-01T00:00:00.000Z')
        const input = await prepare(new Date('2000-01-02T00:00:00.000Z'), 'running', undefined, past)
        expect(await store.appendCallbackEvent(input)).toBe('refused')
        await finish(input.runId, past.toISOString())
        expect(await store.appendCallbackEvent(input)).toBe('refused')
        expect(await logged(input.runId)).toEqual([])
    })

    it('never accepts a finish time it cannot read', async () => {
        for (const value of dialect === 'postgres' ? ['infinity', '-infinity'] : ['not a time', '']) {
            const input = await prepare()
            await finish(input.runId, value)
            expect(await store.appendCallbackEvent(input)).toBe('refused')
            expect(await logged(input.runId)).toEqual([])
        }
    })

    it.runIf(dialect !== 'postgres')('reads stored times as instants, whatever their offset', async () => {
        const offset = (at: Date, hours: 7 | -7) =>
            new Date(at.getTime() + hours * 3600_000)
                .toISOString()
                .replace('Z', hours > 0 ? '+07:00' : '-07:00')
        const input = await prepare()
        const auditAt = (at: string) =>
            write(sql`INSERT INTO run_event (org_id, run_id, type, to_status, payload, actor, created_at)
                VALUES (${input.orgId}, ${input.runId}, 'status_changed', 'succeeded', '{}', 'system', ${at})`)
        // Compared as text, each of these would answer the other way.
        await finish(input.runId, offset(ago(16), 7))
        expect(await store.appendCallbackEvent(input)).toBe('late')
        await finish(input.runId, offset(ago(14), -7))
        expect(await store.appendCallbackEvent(input)).toBe('added')
        await finish(input.runId, ago(-60).toISOString())
        await auditAt(offset(ago(16), 7))
        expect(await store.appendCallbackEvent(input)).toBe('late')
        await auditAt('not a time')
        expect(await store.appendCallbackEvent(input)).toBe('refused')
        expect(await logged(input.runId)).toHaveLength(1)
    })

    it.runIf(dialect !== 'postgres')(
        'claims no event it did not write, and repeats no driver error',
        async () => {
            const input = await prepare(undefined, 'running', undefined, new Date('2000-01-01T00:00:00.000Z'))
            const trigger = (action: 'IGNORE' | 'ABORT') =>
                write(
                    sql.raw(`CREATE TRIGGER drop_event BEFORE INSERT ON run_event BEGIN
                    SELECT RAISE(${action === 'IGNORE' ? 'IGNORE' : "ABORT, 'boom'"}); END`)
                )
            await trigger('IGNORE')
            expect(await store.appendCallbackEvent(input)).toBe('refused')
            await write(sql`DROP TRIGGER drop_event`)
            await trigger('ABORT')
            const thrown = await store.appendCallbackEvent(input).catch((error: Error) => error)
            const code = dialect === 'sqlite' ? ' (SQLITE_CONSTRAINT_TRIGGER)' : ''
            expect(thrown).toEqual(
                new Error(`Could not add the callback event${code}. Retry or contact an administrator.`)
            )
            expect((thrown as Error).cause).toBeUndefined()
            await unchanged(input)
        }
    )

    it.runIf(dialect === 'postgres')(
        'shares the run lock, reports contention as busy, and takes its time after a lock wait',
        async () => {
            const input = await prepare()
            const holder = await (store.authDatabase.db as PgDb).$client.connect()
            const hold = async (lock: 'SHARE' | 'UPDATE') => {
                await holder.query('BEGIN')
                await holder.query(`SELECT id FROM run WHERE id = $1 FOR ${lock}`, [input.runId])
            }
            try {
                // As another event append holds it: this must not wait.
                await hold('SHARE')
                expect(await store.appendCallbackEvent(input)).toBe('added')
                await holder.query('ROLLBACK')

                await hold('UPDATE')
                await expect(store.appendCallbackEvent(input)).rejects.toBeInstanceOf(CallbackResultBusyError)
                expect(await logged(input.runId)).toHaveLength(1)
                await holder.query('ROLLBACK')

                // A stalled runner can release after the writer's lock_timeout: that attempt is repeated.
                for (let attempt = 1; ; attempt++) {
                    await hold('UPDATE')
                    let settled = false
                    const appended = store
                        .appendCallbackEvent(input)
                        .catch((error: unknown) => error)
                        .finally(() => {
                            settled = true
                        })
                    let waited = false
                    while (!waited && !settled) {
                        const blocked = await holder.query(`SELECT 1 FROM pg_locks
                            WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`)
                        waited = blocked.rows.length > 0
                        if (!waited) await new Promise((resolve) => setTimeout(resolve, 5))
                    }
                    const released = await holder.query<{ at: Date }>('SELECT clock_timestamp() AS at')
                    await holder.query('ROLLBACK')
                    const outcome = await appended
                    if (outcome instanceof CallbackResultBusyError && attempt < 5) continue
                    expect(outcome).toBe('added')
                    expect(waited).toBe(true)
                    const events = await logged(input.runId)
                    expect(events).toHaveLength(2)
                    expect(events[1]?.createdAt.getTime()).toBeGreaterThanOrEqual(
                        released.rows[0]?.at.getTime() ?? Number.NaN
                    )
                    break
                }
            } finally {
                holder.release(true)
            }
        }
    )

    describe('a disagreement between a workflow and its provider', () => {
        /** A run ended as `status`; with `providerStatus`, as the reconciler ends one. */
        async function ended(status: 'succeeded' | 'failed' | 'cancelled', providerStatus?: string) {
            const { runId, orgId } = await prepare()
            const result = { conclusion: status, ...(providerStatus && { providerStatus }) }
            expect(
                await store.transition({
                    id: runId,
                    from: ['running'],
                    to: status,
                    now: clock.now(),
                    patch: { result }
                })
            ).toBe(true)
            return { runId, orgId, reported: 'succeeded' as const }
        }
        const told = async (runId: string) =>
            (await store.listRunEvents(runId)).filter(({ type }) => type === 'error')

        it('is put on the timeline once, with the two statuses', async () => {
            const input = await ended('failed', 'failure')

            expect(await store.recordCallbackMismatch(input)).toBe(true)
            expect(await store.recordCallbackMismatch(input)).toBe(false)
            expect(await store.recordCallbackMismatch({ ...input, reported: 'cancelled' })).toBe(false)

            const events = await told(input.runId)
            expect(events).toMatchObject([{ actor: 'system', fromStatus: null, toStatus: null }])
            expect(events[0]?.payload).toEqual({
                during: 'callback',
                code: 'CALLBACK_MISMATCH',
                reported: 'succeeded',
                provider: 'failed'
            })
            expect(events[0]?.createdAt.getTime()).toBeGreaterThan(0)
        })

        it('is told to one of two writers at once', async () => {
            const input = await ended('cancelled', 'cancelled')

            const answers = await Promise.all([
                store.recordCallbackMismatch(input),
                store.recordCallbackMismatch(input)
            ])

            expect(answers.sort()).toEqual([false, true])
            expect(await told(input.runId)).toHaveLength(1)
        })

        it('is not told of a run its provider did not end another way', async () => {
            const agreed = await ended('succeeded', 'success')
            const byItsOwnReport = await ended('failed')
            const failed = await ended('failed', 'failure')
            const running = await prepare()
            const none = [
                agreed,
                byItsOwnReport,
                { runId: running.runId, orgId: running.orgId, reported: 'succeeded' as const },
                { ...failed, orgId: ids.next() },
                { ...failed, runId: ids.next() },
                { ...failed, runId: 'not-an-id' },
                { ...failed, reported: 'timed_out' as 'failed' }
            ]

            for (const input of none) expect(await store.recordCallbackMismatch(input)).toBe(false)
            for (const { runId } of [agreed, byItsOwnReport, failed, running]) {
                expect(await told(runId)).toEqual([])
            }
        })
    })
})

it('recognizes PostgreSQL contention without treating ordinary failures as busy', () => {
    expect(isPgWriteBusy(new Error('query failed', { cause: { code: '55P03' } }))).toBe(true)
    expect(isPgWriteBusy({ code: '40P01' })).toBe(true)
    expect(isPgWriteBusy({ code: '57014' })).toBe(true)
    expect(isPgWriteBusy({ code: '23514' })).toBe(false)
})
