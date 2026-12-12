// SPDX-License-Identifier: Apache-2.0
// RunStore on Postgres. Atomic groups are transactions; winners are decided by RETURNING; job claims use
// FOR UPDATE SKIP LOCKED so any number of workers can share the queue (.plan/10 §24.3).

import type { RunPatch } from '@grantgate/core'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { Pool } from 'pg'
import { isUuid } from './config-store.ts'
import { run, runEvent } from './schema/pg.ts'
import { lockHoldingList } from './schema/shared.ts'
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

export type PgDb = NodePgDatabase & { $client: Pool }
export type Tx = Parameters<Parameters<PgDb['transaction']>[0]>[0]

const runColumns = {
    id: run.id,
    number: run.number,
    status: run.status,
    lockKey: run.lockKey,
    actorId: run.actorId,
    version: run.version
}

const dedupeSkip = sql`ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('pending', 'running') DO NOTHING`

interface RawJob {
    id: string
    org_id: string | null
    type: string
    status: string
    attempts: number
    max_attempts: number
    payload: unknown
    dedupe_key: string | null
    run_at: Date | string
    created_at: Date | string
    last_error: JobFailure | null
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
    payload: row.payload,
    dedupeKey: row.dedupe_key,
    // A raw query may hand timestamps back as text.
    runAt: new Date(row.run_at),
    createdAt: new Date(row.created_at),
    lastError: row.last_error
})

/** Jobs of these types only (a worker claims the types it has handlers for), or every type. */
const typeFilter = (types?: readonly string[]) =>
    types === undefined
        ? sql`true`
        : types.length === 0
          ? sql`false`
          : sql`type IN (${sql.join(
                types.map((type) => sql`${type}`),
                sql`, `
            )})`

/** The job is still running under this claim: this worker, this attempt. */
const heldBy = (claim: JobClaim) =>
    sql`id = ${claim.id}::uuid AND status = 'running' AND locked_by = ${claim.worker} AND attempts = ${claim.attempts}`

/** Inserts one job. Conflicts abort the transaction unless the job asks to skip a dedupe duplicate. */
export async function insertJob(tx: Tx, item: NewJob): Promise<number> {
    const result = await tx.execute<Record<string, unknown>>(sql`
        INSERT INTO job (id, org_id, type, payload, status, priority, run_at, max_attempts, dedupe_key, created_at, updated_at)
        VALUES (${item.id}::uuid, ${item.orgId}::uuid, ${item.type}, ${JSON.stringify(item.payload)}::jsonb, 'pending',
                ${item.priority ?? 0}, ${item.runAt}::timestamptz, ${item.maxAttempts ?? 5}, ${item.dedupeKey ?? null},
                ${item.runAt}::timestamptz, ${item.runAt}::timestamptz)
        ${item.onDuplicate === 'skip' ? dedupeSkip : sql``}`)

    return result.rowCount ?? 0
}

/** The run columns a patch sets; undefined fields are left alone. */
function patchColumns(patch: RunPatch = {}): Partial<typeof run.$inferInsert> {
    return Object.fromEntries(
        Object.entries({
            externalRef: patch.externalRef,
            executorState: patch.executorState,
            dispatchUncertain: patch.dispatchUncertain,
            callbackTokenHash: patch.callbackTokenHash,
            callbackTokenExpiresAt: patch.callbackTokenExpiresAt,
            result: patch.result,
            startedAt: patch.startedAt,
            finishedAt: patch.finishedAt,
            timeoutAt: patch.timeoutAt,
            nextReconcileAt: patch.nextReconcileAt
        }).filter(([, value]) => value !== undefined)
    )
}

/** Inserts the event with the run's org, or nothing when the run does not exist. */
async function insertEvent(tx: Tx, runId: string, event: NewRunEvent, now: Date): Promise<number> {
    const result = await tx.execute<Record<string, unknown>>(sql`
        INSERT INTO run_event (org_id, run_id, type, from_status, to_status, payload, actor, created_at)
        SELECT org_id, id, ${event.type}, ${event.fromStatus ?? null}, ${event.toStatus ?? null},
               ${JSON.stringify(event.payload ?? {})}::jsonb, ${event.actor}, ${now}::timestamptz
        FROM run WHERE id = ${runId}::uuid`)

    return result.rowCount ?? 0
}

export function createPgStore(db: PgDb): RunStore {
    // Ids are uuid columns here; anything else is not found, as on SQLite and D1.
    const getRun = async (id: string) =>
        isUuid(id)
            ? ((await db.select(runColumns).from(run).where(eq(run.id, id)).limit(1))[0] as
                  | RunRow
                  | undefined)
            : undefined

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

        const holders = await db.execute<RunRow>(sql`
            SELECT id, number, status, lock_key AS "lockKey", actor_id AS "actorId", version FROM run
            WHERE status IN (${lockHoldingList})
              AND ((${input.lockKey}::text IS NOT NULL AND lock_key = ${input.lockKey})
                OR (${input.envKey}::text IS NOT NULL AND env_key = ${input.envKey}
                    AND (env_exclusive OR ${input.envExclusive})))
            LIMIT 1`)

        return holders.rows[0] ? { created: false, reason: 'locked', holder: holders.rows[0] } : undefined
    }

    return {
        async createRun(input: NewRun, jobs: readonly NewJob[] = []): Promise<CreateRunResult> {
            for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt += 1) {
                const created = await db.transaction(async (tx) => {
                    // Serialize run creation per project: run numbers never collide and the environment check
                    // below cannot be raced. Projects create a few runs a minute, so this costs nothing.
                    await tx.execute(
                        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`run:${input.projectId}`}, 0))`
                    )

                    const inserted = await tx.execute<{ id: string }>(sql`
                        INSERT INTO run (id, org_id, project_id, number, action_id, release_id, environment_id, status,
                                         lock_key, env_key, env_exclusive, actor_id, source, idempotency_key,
                                         created_at, updated_at)
                        SELECT ${input.id}::uuid, ${input.orgId}::uuid, ${input.projectId}::uuid,
                               (SELECT COALESCE(MAX(number), 0) + 1 FROM run WHERE project_id = ${input.projectId}::uuid),
                               ${input.actionId}, ${input.releaseId}::uuid, ${input.environmentId}, ${input.status},
                               ${input.lockKey}, ${input.envKey}, ${input.envExclusive}, ${input.actorId}, ${input.source},
                               ${input.idempotencyKey ?? null}, ${input.now}::timestamptz, ${input.now}::timestamptz
                        WHERE ${input.envKey}::text IS NULL OR NOT EXISTS (
                            SELECT 1 FROM run WHERE env_key = ${input.envKey} AND status IN (${lockHoldingList})
                              AND (env_exclusive OR ${input.envExclusive}))
                        ON CONFLICT DO NOTHING
                        RETURNING id`)

                    if (inserted.rows.length === 0) {
                        return false
                    }

                    for (const item of jobs) {
                        await insertJob(tx, item)
                    }

                    return true
                })

                if (created) {
                    return { created: true, run: (await getRun(input.id)) as RunRow }
                }

                const conflict = await explain(input)

                if (conflict) {
                    return conflict
                }
                // The lock holder finished between the insert and the lookup: try again.
            }

            throw new Error(`Run ${input.id} could not be created after ${MAX_CREATE_ATTEMPTS} attempts`)
        },

        async transition(
            { id, from, to, now, expectedVersion, patch, events = [] }: Transition,
            jobs: readonly NewJob[] = []
        ) {
            if (!isUuid(id)) {
                return false
            }

            return db.transaction(async (tx) => {
                const updated = await tx
                    .update(run)
                    .set({
                        ...patchColumns(patch),
                        status: to,
                        updatedAt: now,
                        version: sql`${run.version} + 1`
                    })
                    .where(
                        and(
                            eq(run.id, id),
                            inArray(run.status, [...from]),
                            expectedVersion === undefined ? undefined : eq(run.version, expectedVersion)
                        )
                    )
                    .returning({ id: run.id })

                // Losing the race (0 rows) means no side effects at all.
                if (updated.length === 0) {
                    return false
                }

                for (const event of events) {
                    await insertEvent(tx, id, event, now)
                }

                for (const item of jobs) {
                    await insertJob(tx, item)
                }

                return true
            })
        },

        async enqueue(item: NewJob) {
            return db.transaction(async (tx) => (await insertJob(tx, { onDuplicate: 'skip', ...item })) === 1)
        },

        async claimJobs(worker: string, limit: number, now: Date, types?: readonly string[]) {
            const ofType = typeFilter(types)

            return db.transaction(async (tx) => {
                await tx.execute(sql`
                    UPDATE job SET status = 'dead', finished_at = ${now}::timestamptz, updated_at = ${now}::timestamptz
                    WHERE attempts >= max_attempts AND ${ofType}
                      AND (status = 'pending' OR (status = 'running' AND locked_until < ${now}::timestamptz))`)

                const result = await tx.execute<RawJob>(sql`
                    UPDATE job SET status = 'running', locked_by = ${worker},
                                   locked_until = ${now}::timestamptz + make_interval(secs => ${LOCK_SECONDS}),
                                   attempts = attempts + 1, updated_at = ${now}::timestamptz
                    WHERE id IN (
                        SELECT id FROM job
                        WHERE attempts < max_attempts AND ${ofType}
                          AND ((status = 'pending' AND run_at <= ${now}::timestamptz)
                            OR (status = 'running' AND locked_until < ${now}::timestamptz))
                        ORDER BY priority DESC, run_at
                        LIMIT ${limit}
                        FOR UPDATE SKIP LOCKED
                    )
                    RETURNING ${jobColumns}`)

                return result.rows.map(toJobRow)
            })
        },

        async completeJob(claim: JobClaim, now: Date) {
            if (!isUuid(claim.id)) {
                return false
            }

            const result = await db.execute<{ id: string }>(sql`
                UPDATE job SET status = 'succeeded', finished_at = ${now}::timestamptz, updated_at = ${now}::timestamptz,
                               locked_by = NULL, locked_until = NULL
                WHERE ${heldBy(claim)}
                RETURNING id`)

            return result.rows.length === 1
        },

        async failJob(claim: JobClaim, failure: JobFailure, retryAt: Date | null, now: Date) {
            if (!isUuid(claim.id)) {
                return false
            }

            const retries = retryAt ? sql`attempts < max_attempts` : sql`false`
            const result = await db.execute<{ id: string }>(sql`
                UPDATE job SET
                    status = CASE WHEN ${retries} THEN 'pending' ELSE 'dead' END,
                    finished_at = CASE WHEN ${retries} THEN NULL ELSE ${now}::timestamptz END,
                    run_at = COALESCE(${retryAt}::timestamptz, run_at),
                    last_error = ${JSON.stringify(failure)}::jsonb, updated_at = ${now}::timestamptz,
                    locked_by = NULL, locked_until = NULL
                WHERE ${heldBy(claim)}
                RETURNING id`)

            return result.rows.length === 1
        },

        async deferJob(claim: JobClaim, runAt: Date, now: Date) {
            if (!isUuid(claim.id)) {
                return false
            }

            const result = await db.execute<{ id: string }>(sql`
                UPDATE job SET status = 'pending', run_at = ${runAt}::timestamptz, attempts = attempts - 1,
                               locked_by = NULL, locked_until = NULL, updated_at = ${now}::timestamptz
                WHERE ${heldBy(claim)}
                RETURNING id`)

            return result.rows.length === 1
        },

        async pruneJobs(before: { succeeded: Date; dead: Date }) {
            const result = await db.execute<{ id: string }>(sql`
                DELETE FROM job
                WHERE (status = 'succeeded' AND finished_at < ${before.succeeded}::timestamptz)
                   OR (status = 'dead' AND finished_at < ${before.dead}::timestamptz)
                RETURNING id`)

            return result.rows.length
        },

        getRun,

        async getRunDetail(id: string): Promise<RunDetail | undefined> {
            if (!isUuid(id)) {
                return undefined
            }

            const [row] = await db.select().from(run).where(eq(run.id, id)).limit(1)

            return (
                row && {
                    id: row.id,
                    orgId: row.orgId,
                    number: row.number,
                    status: row.status as RunDetail['status'],
                    actorId: row.actorId,
                    version: row.version,
                    externalRef: row.externalRef as RunDetail['externalRef'],
                    executorState: row.executorState as RunDetail['executorState'],
                    dispatchUncertain: row.dispatchUncertain,
                    callbackTokenHash: row.callbackTokenHash,
                    callbackTokenExpiresAt: row.callbackTokenExpiresAt,
                    result: row.result as RunDetail['result'],
                    startedAt: row.startedAt,
                    finishedAt: row.finishedAt,
                    timeoutAt: row.timeoutAt,
                    nextReconcileAt: row.nextReconcileAt,
                    updatedAt: row.updatedAt
                }
            )
        },

        async appendRunEvent(runId: string, event: NewRunEvent, now: Date) {
            return isUuid(runId) && (await db.transaction((tx) => insertEvent(tx, runId, event, now))) === 1
        },

        async listRunEvents(runId: string): Promise<RunEventRow[]> {
            if (!isUuid(runId)) {
                return []
            }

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
                payload: row.payload as Record<string, unknown>
            }))
        },

        async listJobs(): Promise<JobRow[]> {
            return (await db.execute<RawJob>(sql`SELECT ${jobColumns} FROM job`)).rows.map(toJobRow)
        },

        close: () => db.$client.end()
    }
}
