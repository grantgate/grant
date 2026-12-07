// SPDX-License-Identifier: Apache-2.0
// RunStore on SQLite, shared by better-sqlite3 (Node) and D1 (Workers). The only difference between the
// two is how a group of statements is made atomic: a transaction on better-sqlite3, batch() on D1.
// Nothing here may import Node APIs: the D1 entry bundles this file for Workers.

import { and, eq, inArray, sql } from 'drizzle-orm'
import type { SQLiteAsyncDatabase } from 'drizzle-orm/sqlite-core'
import { lockHoldingList } from './schema/shared.ts'
import { job, run } from './schema/sqlite.ts'
import {
    type CreateRunResult,
    type JobRow,
    LOCK_SECONDS,
    MAX_CREATE_ATTEMPTS,
    type NewJob,
    type NewRun,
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

const iso = (date: Date) => date.toISOString()
const bool = (value: boolean) => (value ? 1 : 0)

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
function jobIf(item: NewJob, condition: ReturnType<typeof sql>): Statement {
    const at = iso(item.runAt)

    return (db) =>
        db.run(sql`
            INSERT INTO job (id, org_id, type, payload, status, priority, run_at, max_attempts, dedupe_key, created_at, updated_at)
            SELECT ${item.id}, ${item.orgId}, ${item.type}, ${JSON.stringify(item.payload)}, 'pending', ${item.priority ?? 0},
                   ${at}, ${item.maxAttempts ?? 5}, ${item.dedupeKey ?? null}, ${at}, ${at}
            WHERE ${condition}
            ${item.onDuplicate === 'skip' ? dedupeSkip : sql``}`)
}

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

        async transition({ id, from, to, now }: Transition, jobs: readonly NewJob[] = []) {
            const token = crypto.randomUUID()
            const update: Statement = (db) =>
                db
                    .update(run)
                    .set({
                        status: to,
                        updatedAt: iso(now),
                        version: sql`${run.version} + 1`,
                        opToken: token
                    })
                    .where(and(eq(run.id, id), inArray(run.status, [...from])))

            const changes = await driver.atomic([
                update,
                ...jobs.map((item) => jobIf(item, ownedBy(id, token)))
            ])

            return changes[0] === 1
        },

        async enqueue(item: NewJob) {
            const changes = await driver.atomic([jobIf({ onDuplicate: 'skip', ...item }, sql`1 = 1`)])

            return changes[0] === 1
        },

        async claimJobs(worker: string, limit: number, now: Date) {
            // SQLite has one writer, so a single UPDATE … RETURNING is already exclusive.
            const at = iso(now)
            const lockedUntil = iso(new Date(now.getTime() + LOCK_SECONDS * 1000))

            await db.run(sql`
                UPDATE job SET status = 'dead', finished_at = ${at}, updated_at = ${at}
                WHERE attempts >= max_attempts
                  AND (status = 'pending' OR (status = 'running' AND locked_until < ${at}))`)

            const rows = await db.all<{
                id: string
                type: string
                status: string
                attempts: number
                payload: string
                dedupe_key: string | null
            }>(sql`
                UPDATE job SET status = 'running', locked_by = ${worker}, locked_until = ${lockedUntil},
                               attempts = attempts + 1, updated_at = ${at}
                WHERE id IN (
                    SELECT id FROM job
                    WHERE attempts < max_attempts
                      AND ((status = 'pending' AND run_at <= ${at}) OR (status = 'running' AND locked_until < ${at}))
                    ORDER BY priority DESC, run_at LIMIT ${limit}
                )
                RETURNING id, type, status, attempts, payload, dedupe_key`)

            return rows.map(({ dedupe_key, payload, ...row }) => ({
                ...row,
                payload: JSON.parse(payload),
                dedupeKey: dedupe_key
            }))
        },

        getRun,

        async listJobs(): Promise<JobRow[]> {
            const rows = await db.select().from(job)

            return rows.map((row) => ({ ...row, payload: JSON.parse(row.payload) }))
        },

        close: () => driver.close()
    }
}
