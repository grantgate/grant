// SPDX-License-Identifier: Apache-2.0
// RunStore on SQLite, shared by better-sqlite3 (Node) and D1 (Workers). The only difference between the
// two is how a group of statements is made atomic: a transaction on better-sqlite3, batch() on D1.
// Nothing here may import Node APIs: the D1 entry bundles this file for Workers.

import type { RunPatch } from '@grantgate/core'
import { and, asc, eq, inArray, type SQL, sql } from 'drizzle-orm'
import type { SQLiteAsyncDatabase } from 'drizzle-orm/sqlite-core'
import { lockHoldingList } from './schema/shared.ts'
import { run, runEvent } from './schema/sqlite.ts'
import {
    type CreateRunResult,
    type JobClaim,
    type JobFailure,
    type JobRow,
    LOCK_SECONDS,
    MAX_CREATE_ATTEMPTS,
    type NewJob,
    type NewRun,
    type NewRunEvent,
    type RunDetail,
    type RunEventRow,
    type RunRow,
    type RunStore,
    type Transition
} from './store.ts'

// biome-ignore lint/suspicious/noExplicitAny: both drivers share this base type; run results differ.
export type SqliteDb = SQLiteAsyncDatabase<'sync' | 'async', any, any>

/**
 * A statement in an atomic group, built lazily. On a sync driver (better-sqlite3) `db.run(sql)` executes
 * as soon as it is called, so building it early would run it outside the transaction.
 */
export type Statement = (db: SqliteDb) => unknown

export interface SqliteDriver {
    db: SqliteDb
    /** Runs every statement or none of them, and returns how many rows each one changed. */
    atomic(statements: Statement[]): Promise<number[]>
    close(): Promise<void>
}

export const iso = (date: Date) => date.toISOString()
const bool = (value: boolean) => (value ? 1 : 0)
export const isoOrNull = (date: Date | null) => (date ? iso(date) : null)
const jsonOrNull = (value: unknown) => (value === null ? null : JSON.stringify(value))
const parse = <T>(text: string | null): T | null => (text === null ? null : (JSON.parse(text) as T))
const date = (text: string | null) => (text === null ? null : new Date(text))

/** The run columns a patch sets; undefined fields are left alone. */
function patchColumns(patch: RunPatch = {}): Partial<typeof run.$inferInsert> {
    const columns: Partial<typeof run.$inferInsert> = {}
    const set = <K extends keyof typeof columns>(key: K, value: (typeof columns)[K] | undefined) => {
        if (value !== undefined) {
            columns[key] = value
        }
    }

    set('externalRef', patch.externalRef === undefined ? undefined : jsonOrNull(patch.externalRef))
    set('executorState', patch.executorState === undefined ? undefined : jsonOrNull(patch.executorState))
    set('dispatchUncertain', patch.dispatchUncertain)
    set('callbackTokenHash', patch.callbackTokenHash)
    set('result', patch.result === undefined ? undefined : jsonOrNull(patch.result))

    for (const key of [
        'callbackTokenExpiresAt',
        'startedAt',
        'finishedAt',
        'timeoutAt',
        'nextReconcileAt'
    ] as const) {
        set(key, patch[key] === undefined ? undefined : isoOrNull(patch[key]))
    }

    return columns
}

/** INSERT INTO run_event SELECT … FROM run, so the event exists only when `condition` holds for the run. */
function eventIf(runId: string, event: NewRunEvent, now: Date, condition: SQL): Statement {
    return (db) =>
        db.run(sql`
            INSERT INTO run_event (org_id, run_id, type, from_status, to_status, payload, actor, created_at)
            SELECT org_id, id, ${event.type}, ${event.fromStatus ?? null}, ${event.toStatus ?? null},
                   ${JSON.stringify(event.payload ?? {})}, ${event.actor}, ${iso(now)}
            FROM run WHERE id = ${runId} AND ${condition}`)
}

const runColumns = {
    id: run.id,
    number: run.number,
    status: run.status,
    lockKey: run.lockKey,
    actorId: run.actorId,
    version: run.version
}

/** True only inside the atomic group of the call that wrote this token. */
const ownedBy = (runId: string, token: string) =>
    sql`EXISTS (SELECT 1 FROM run WHERE id = ${runId} AND op_token = ${token})`

const dedupeSkip = sql`ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('pending', 'running') DO NOTHING`

/** INSERT INTO job SELECT … WHERE condition. Conflicts fail the group unless the job asks to skip. */
export function jobIf(item: NewJob, condition: ReturnType<typeof sql>): Statement {
    const at = iso(item.runAt)

    return (db) =>
        db.run(sql`
            INSERT INTO job (id, org_id, type, payload, status, priority, run_at, max_attempts, dedupe_key, created_at, updated_at)
            SELECT ${item.id}, ${item.orgId}, ${item.type}, ${JSON.stringify(item.payload)}, 'pending', ${item.priority ?? 0},
                   ${at}, ${item.maxAttempts ?? 5}, ${item.dedupeKey ?? null}, ${at}, ${at}
            WHERE ${condition}
            ${item.onDuplicate === 'skip' ? dedupeSkip : sql``}`)
}

interface RawJob {
    id: string
    org_id: string | null
    type: string
    status: string
    attempts: number
    max_attempts: number
    payload: string
    dedupe_key: string | null
    run_at: string
    created_at: string
    last_error: string | null
}

const jobColumns = sql.raw(
    'id, org_id, type, status, attempts, max_attempts, payload, dedupe_key, run_at, created_at, last_error'
)

const toJobRow = (row: RawJob): JobRow => ({
    id: row.id,
    orgId: row.org_id,
    type: row.type,
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    payload: JSON.parse(row.payload),
    dedupeKey: row.dedupe_key,
    runAt: new Date(row.run_at),
    createdAt: new Date(row.created_at),
    lastError: row.last_error === null ? null : (JSON.parse(row.last_error) as JobFailure)
})

/** Jobs of these types only (a worker claims the types it has handlers for), or every type. */
const typeFilter = (types?: readonly string[]) =>
    types === undefined
        ? sql`1 = 1`
        : types.length === 0
          ? sql`1 = 0`
          : sql`type IN (${sql.join(
                types.map((type) => sql`${type}`),
                sql`, `
            )})`

/** The job is still running under this claim: this worker, this attempt. */
const heldBy = (claim: JobClaim) =>
    sql`id = ${claim.id} AND status = 'running' AND locked_by = ${claim.worker} AND attempts = ${claim.attempts}`

export function createSqliteStore(driver: SqliteDriver): RunStore {
    const { db } = driver

    const getRun = async (id: string) =>
        (await db.select(runColumns).from(run).where(eq(run.id, id)).limit(1))[0] as RunRow | undefined

    /** Why a run was not inserted, or undefined when the cause is gone and the insert should be retried. */
    async function explain(input: NewRun): Promise<CreateRunResult | undefined> {
        const sameId = await getRun(input.id)

        if (sameId) {
            return { created: false, reason: 'duplicate', existing: sameId }
        }

        // Before the lock: a retried request still holds its own lock, and must get its run back.
        if (input.idempotencyKey) {
            const [existing] = await db
                .select(runColumns)
                .from(run)
                .where(and(eq(run.orgId, input.orgId), eq(run.idempotencyKey, input.idempotencyKey)))
                .limit(1)

            if (existing) {
                return { created: false, reason: 'duplicate', existing: existing as RunRow }
            }
        }

        const holders = await db.all<RunRow>(sql`
            SELECT id, number, status, lock_key AS lockKey, actor_id AS actorId, version FROM run
            WHERE status IN (${lockHoldingList})
              AND ((${input.lockKey} IS NOT NULL AND lock_key = ${input.lockKey})
                OR (${input.envKey} IS NOT NULL AND env_key = ${input.envKey}
                    AND (env_exclusive = 1 OR ${bool(input.envExclusive)} = 1)))
            LIMIT 1`)

        return holders[0] ? { created: false, reason: 'locked', holder: holders[0] } : undefined
    }

    return {
        async createRun(input: NewRun, jobs: readonly NewJob[] = []): Promise<CreateRunResult> {
            const now = iso(input.now)

            for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt += 1) {
                const token = crypto.randomUUID()
                const insertRun: Statement = (db) =>
                    db.run(sql`
                        INSERT INTO run (id, org_id, project_id, number, action_id, release_id, environment_id, status,
                                         lock_key, env_key, env_exclusive, op_token, actor_id, source, idempotency_key,
                                         created_at, updated_at)
                        SELECT ${input.id}, ${input.orgId}, ${input.projectId},
                               (SELECT COALESCE(MAX(number), 0) + 1 FROM run WHERE project_id = ${input.projectId}),
                               ${input.actionId}, ${input.releaseId}, ${input.environmentId}, ${input.status},
                               ${input.lockKey}, ${input.envKey}, ${bool(input.envExclusive)}, ${token}, ${input.actorId},
                               ${input.source}, ${input.idempotencyKey ?? null}, ${now}, ${now}
                        WHERE ${input.envKey} IS NULL OR NOT EXISTS (
                            SELECT 1 FROM run WHERE env_key = ${input.envKey} AND status IN (${lockHoldingList})
                              AND (env_exclusive = 1 OR ${bool(input.envExclusive)} = 1))
                        ON CONFLICT DO NOTHING`)

                const changes = await driver.atomic([
                    insertRun,
                    ...jobs.map((item) => jobIf(item, ownedBy(input.id, token)))
                ])

                if (changes[0] === 1) {
                    return { created: true, run: (await getRun(input.id)) as RunRow }
                }

                const conflict = await explain(input)

                if (conflict) {
                    return conflict
                }
                // Lost a run-number race, or the holder finished in between: try again.
            }

            throw new Error(`Run ${input.id} could not be created after ${MAX_CREATE_ATTEMPTS} attempts`)
        },

        async transition(
            { id, from, to, now, expectedVersion, patch, events = [] }: Transition,
            jobs: readonly NewJob[] = []
        ) {
            const token = crypto.randomUUID()
            const update: Statement = (db) =>
                db
                    .update(run)
                    .set({
                        ...patchColumns(patch),
                        status: to,
                        updatedAt: iso(now),
                        version: sql`${run.version} + 1`,
                        opToken: token
                    })
                    .where(
                        and(
                            eq(run.id, id),
                            inArray(run.status, [...from]),
                            expectedVersion === undefined ? undefined : eq(run.version, expectedVersion)
                        )
                    )

            const changes = await driver.atomic([
                update,
                ...events.map((event) => eventIf(id, event, now, sql`op_token = ${token}`)),
                ...jobs.map((item) => jobIf(item, ownedBy(id, token)))
            ])

            return changes[0] === 1
        },

        async getRunDetail(id: string): Promise<RunDetail | undefined> {
            const [row] = await db.select().from(run).where(eq(run.id, id)).limit(1)

            return (
                row && {
                    id: row.id,
                    orgId: row.orgId,
                    number: row.number,
                    status: row.status as RunDetail['status'],
                    actorId: row.actorId,
                    version: row.version,
                    externalRef: parse(row.externalRef),
                    executorState: parse(row.executorState),
                    dispatchUncertain: row.dispatchUncertain,
                    callbackTokenHash: row.callbackTokenHash,
                    callbackTokenExpiresAt: date(row.callbackTokenExpiresAt),
                    result: parse(row.result),
                    startedAt: date(row.startedAt),
                    finishedAt: date(row.finishedAt),
                    timeoutAt: date(row.timeoutAt),
                    nextReconcileAt: date(row.nextReconcileAt),
                    updatedAt: new Date(row.updatedAt)
                }
            )
        },

        async appendRunEvent(runId: string, event: NewRunEvent, now: Date) {
            const [changes] = await driver.atomic([eventIf(runId, event, now, sql`1 = 1`)])

            return changes === 1
        },

        async listRunEvents(runId: string): Promise<RunEventRow[]> {
            const rows = await db
                .select()
                .from(runEvent)
                .where(eq(runEvent.runId, runId))
                .orderBy(asc(runEvent.id))

            return rows.map(({ orgId: _org, ...row }) => ({
                ...row,
                type: row.type as RunEventRow['type'],
                fromStatus: row.fromStatus as RunEventRow['fromStatus'],
                toStatus: row.toStatus as RunEventRow['toStatus'],
                payload: JSON.parse(row.payload) as Record<string, unknown>,
                createdAt: new Date(row.createdAt)
            }))
        },

        async enqueue(item: NewJob) {
            const changes = await driver.atomic([jobIf({ onDuplicate: 'skip', ...item }, sql`1 = 1`)])

            return changes[0] === 1
        },

        async claimJobs(worker: string, limit: number, now: Date, types?: readonly string[]) {
            // SQLite has one writer, so a single UPDATE … RETURNING is already exclusive.
            const at = iso(now)
            const lockedUntil = iso(new Date(now.getTime() + LOCK_SECONDS * 1000))
            const ofType = typeFilter(types)

            await db.run(sql`
                UPDATE job SET status = 'dead', finished_at = ${at}, updated_at = ${at}
                WHERE attempts >= max_attempts AND ${ofType}
                  AND (status = 'pending' OR (status = 'running' AND locked_until < ${at}))`)

            const rows = await db.all<RawJob>(sql`
                UPDATE job SET status = 'running', locked_by = ${worker}, locked_until = ${lockedUntil},
                               attempts = attempts + 1, updated_at = ${at}
                WHERE id IN (
                    SELECT id FROM job
                    WHERE attempts < max_attempts AND ${ofType}
                      AND ((status = 'pending' AND run_at <= ${at}) OR (status = 'running' AND locked_until < ${at}))
                    ORDER BY priority DESC, run_at LIMIT ${limit}
                )
                RETURNING ${jobColumns}`)

            return rows.map(toJobRow)
        },

        async completeJob(claim: JobClaim, now: Date) {
            const at = iso(now)
            const rows = await db.all(sql`
                UPDATE job SET status = 'succeeded', finished_at = ${at}, updated_at = ${at},
                               locked_by = NULL, locked_until = NULL
                WHERE ${heldBy(claim)}
                RETURNING id`)

            return rows.length === 1
        },

        async failJob(claim: JobClaim, failure: JobFailure, retryAt: Date | null, now: Date) {
            const at = iso(now)
            const retry = retryAt ? iso(retryAt) : null
            const rows = await db.all(sql`
                UPDATE job SET
                    status = CASE WHEN ${retry} IS NOT NULL AND attempts < max_attempts THEN 'pending' ELSE 'dead' END,
                    finished_at = CASE WHEN ${retry} IS NOT NULL AND attempts < max_attempts THEN NULL ELSE ${at} END,
                    run_at = COALESCE(${retry}, run_at),
                    last_error = ${JSON.stringify(failure)}, updated_at = ${at},
                    locked_by = NULL, locked_until = NULL
                WHERE ${heldBy(claim)}
                RETURNING id`)

            return rows.length === 1
        },

        async deferJob(claim: JobClaim, runAt: Date, now: Date) {
            const rows = await db.all(sql`
                UPDATE job SET status = 'pending', run_at = ${iso(runAt)}, attempts = attempts - 1,
                               locked_by = NULL, locked_until = NULL, updated_at = ${iso(now)}
                WHERE ${heldBy(claim)}
                RETURNING id`)

            return rows.length === 1
        },

        async pruneJobs(before: { succeeded: Date; dead: Date }) {
            const rows = await db.all(sql`
                DELETE FROM job
                WHERE (status = 'succeeded' AND finished_at < ${iso(before.succeeded)})
                   OR (status = 'dead' AND finished_at < ${iso(before.dead)})
                RETURNING id`)

            return rows.length
        },

        getRun,

        async listJobs(): Promise<JobRow[]> {
            return (await db.all<RawJob>(sql`SELECT ${jobColumns} FROM job`)).map(toJobRow)
        },

        close: () => driver.close()
    }
}
