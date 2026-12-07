// SPDX-License-Identifier: Apache-2.0
// RunStore on Postgres. Atomic groups are a transaction; job claims use FOR UPDATE SKIP LOCKED so any
// number of workers can share the queue (.plan/10 §24.3).

import { LOCK_HOLDING_STATUSES, type RunStatus } from '@grantgate/config-model'
import { and, eq, inArray, sql } from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { Pool } from 'pg'
import { job, run } from './schema/pg.ts'
import type { CreateRunResult, JobRow, NewJob, NewRun, RunRow, RunStore, Transition } from './store.ts'

type PgDb = NodePgDatabase & { $client: Pool }
type Tx = Parameters<Parameters<PgDb['transaction']>[0]>[0]

const runColumns = {
    id: run.id,
    status: run.status,
    lockKey: run.lockKey,
    actorId: run.actorId,
    version: run.version
}

/** INSERT INTO job SELECT … WHERE condition. Parameters are cast, Postgres cannot infer them in a SELECT list. */
const jobIf = (tx: Tx, item: NewJob, condition: ReturnType<typeof sql>) =>
    tx.execute(sql`
        INSERT INTO job (id, org_id, type, payload, status, priority, run_at, dedupe_key, created_at, updated_at)
        SELECT ${item.id}::uuid, ${item.orgId}::uuid, ${item.type}, ${JSON.stringify(item.payload)}::jsonb, 'pending',
               ${item.priority ?? 0}::smallint, ${item.runAt}::timestamptz, ${item.dedupeKey ?? null},
               ${item.runAt}::timestamptz, ${item.runAt}::timestamptz
        WHERE ${condition}
        ON CONFLICT DO NOTHING`)

export function createPgStore(db: PgDb): RunStore {
    const getRun = async (id: string) =>
        (await db.select(runColumns).from(run).where(eq(run.id, id)).limit(1))[0] as RunRow | undefined

    return {
        async createRun(input: NewRun, jobs: readonly NewJob[] = []): Promise<CreateRunResult> {
            await db.transaction(async (tx) => {
                await tx
                    .insert(run)
                    .values({
                        id: input.id,
                        orgId: input.orgId,
                        projectId: input.projectId,
                        number: input.number,
                        actionId: input.actionId,
                        releaseId: input.releaseId,
                        environmentId: input.environmentId,
                        status: input.status,
                        lockKey: input.lockKey,
                        actorId: input.actorId,
                        source: input.source,
                        idempotencyKey: input.idempotencyKey ?? null,
                        createdAt: input.now,
                        updatedAt: input.now
                    })
                    // A concurrent insert on the same lock waits for the other transaction, then does nothing.
                    .onConflictDoNothing()

                for (const item of jobs) {
                    await jobIf(tx, item, sql`EXISTS (SELECT 1 FROM run WHERE id = ${input.id}::uuid)`)
                }
            })

            if (await getRun(input.id)) {
                return { created: true }
            }

            if (input.lockKey) {
                const holder = (
                    await db
                        .select(runColumns)
                        .from(run)
                        .where(
                            and(
                                eq(run.lockKey, input.lockKey),
                                inArray(run.status, [...LOCK_HOLDING_STATUSES])
                            )
                        )
                        .limit(1)
                )[0]

                if (holder) {
                    return { created: false, reason: 'locked', holder: holder as RunRow }
                }
            }

            const existing = (
                await db
                    .select(runColumns)
                    .from(run)
                    .where(
                        and(eq(run.orgId, input.orgId), eq(run.idempotencyKey, input.idempotencyKey ?? ''))
                    )
                    .limit(1)
            )[0]

            if (existing) {
                return { created: false, reason: 'duplicate', existing: existing as RunRow }
            }

            throw new Error(`Run ${input.id} was not created and no conflicting run explains why`)
        },

        async transition({ id, from, to, now }: Transition, jobs: readonly NewJob[] = []) {
            return db.transaction(async (tx) => {
                const updated = await tx
                    .update(run)
                    .set({ status: to, updatedAt: now, version: sql`${run.version} + 1` })
                    .where(and(eq(run.id, id), inArray(run.status, from as RunStatus[])))
                    .returning({ id: run.id })

                // Losing the race (0 rows) means no side effects at all.
                if (updated.length === 0) {
                    return false
                }

                for (const item of jobs) {
                    await jobIf(tx, item, sql`TRUE`)
                }

                return true
            })
        },

        async enqueue(item: NewJob) {
            await db.transaction(async (tx) => {
                await jobIf(tx, item, sql`TRUE`)
            })

            return (await db.select({ id: job.id }).from(job).where(eq(job.id, item.id))).length === 1
        },

        async claimJobs(worker: string, limit: number, now: Date) {
            const result = await db.execute<{
                id: string
                type: string
                status: string
                payload: unknown
                dedupe_key: string | null
            }>(sql`
                UPDATE job SET status = 'running', locked_by = ${worker}, locked_until = ${now}::timestamptz + interval '60 seconds',
                               attempts = attempts + 1, updated_at = ${now}::timestamptz
                WHERE id IN (
                    SELECT id FROM job
                    WHERE (status = 'pending' AND run_at <= ${now}::timestamptz)
                       OR (status = 'running' AND locked_until < ${now}::timestamptz)
                    ORDER BY priority DESC, run_at
                    LIMIT ${limit}
                    FOR UPDATE SKIP LOCKED
                )
                RETURNING id, type, status, payload, dedupe_key`)

            return result.rows.map((row) => ({ ...row, dedupeKey: row.dedupe_key }))
        },

        getRun,

        async listJobs(): Promise<JobRow[]> {
            return db.select().from(job)
        },

        close: () => db.$client.end()
    }
}
