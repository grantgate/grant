// SPDX-License-Identifier: Apache-2.0
// RunStore on SQLite, shared by better-sqlite3 (Node) and D1 (Workers). The only difference between the
// two is how a group of statements is made atomic: a transaction on better-sqlite3, batch() on D1.

import { LOCK_HOLDING_STATUSES, type RunStatus } from '@grantgate/config-model'
import { and, eq, inArray, sql } from 'drizzle-orm'
import type { SQLiteAsyncDatabase } from 'drizzle-orm/sqlite-core'
import { job, run } from './schema/sqlite.ts'
import type { CreateRunResult, JobRow, NewJob, NewRun, RunRow, RunStore, Transition } from './store.ts'

// biome-ignore lint/suspicious/noExplicitAny: both drivers share this base type; run results differ.
export type SqliteDb = SQLiteAsyncDatabase<'sync' | 'async', any, any>

/**
 * A statement in an atomic group, built lazily. On a sync driver (better-sqlite3) `db.run(sql)` executes
 * as soon as it is called, so building it early would run it outside the transaction.
 */
export type Statement = (db: SqliteDb) => unknown

export interface SqliteDriver {
    db: SqliteDb
    /** Runs every statement or none of them. */
    atomic(statements: Statement[]): Promise<void>
    close(): Promise<void>
}

const iso = (date: Date) => date.toISOString()

const runColumns = {
    id: run.id,
    status: run.status,
    lockKey: run.lockKey,
    actorId: run.actorId,
    version: run.version
}

/** INSERT INTO job SELECT … WHERE EXISTS (condition): the job only exists if the condition holds. */
function jobIf(item: NewJob, condition: ReturnType<typeof sql>): Statement {
    return (db) =>
        db.run(sql`
        INSERT INTO job (id, org_id, type, payload, status, priority, run_at, dedupe_key, created_at, updated_at)
        SELECT ${item.id}, ${item.orgId}, ${item.type}, ${JSON.stringify(item.payload)}, 'pending',
               ${item.priority ?? 0}, ${iso(item.runAt)}, ${item.dedupeKey ?? null}, ${iso(item.runAt)}, ${iso(item.runAt)}
        WHERE ${condition}
        ON CONFLICT DO NOTHING`)
}

export function createSqliteStore(driver: SqliteDriver): RunStore {
    const { db } = driver

    const getRun = async (id: string) =>
        (await db.select(runColumns).from(run).where(eq(run.id, id)).limit(1))[0] as RunRow | undefined

    return {
        async createRun(input: NewRun, jobs: readonly NewJob[] = []): Promise<CreateRunResult> {
            const now = iso(input.now)
            const insertRun: Statement = (db) =>
                db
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
                        createdAt: now,
                        updatedAt: now
                    })
                    // Any unique conflict (lock, idempotency key) means "do not create"; we find out which below.
                    .onConflictDoNothing()

            await driver.atomic([
                insertRun,
                ...jobs.map((item) => jobIf(item, sql`EXISTS (SELECT 1 FROM run WHERE id = ${input.id})`))
            ])

            if (await getRun(input.id)) {
                return { created: true }
            }

            return explainConflict(db, input)
        },

        async transition({ id, from, to, now }: Transition, jobs: readonly NewJob[] = []) {
            const at = iso(now)
            const update: Statement = (db) =>
                db
                    .update(run)
                    .set({ status: to, updatedAt: at, version: sql`${run.version} + 1` })
                    .where(and(eq(run.id, id), inArray(run.status, from as RunStatus[])))

            // The winner is the one whose update left status = to with its own timestamp.
            const won = sql`EXISTS (SELECT 1 FROM run WHERE id = ${id} AND status = ${to} AND updated_at = ${at})`

            await driver.atomic([update, ...jobs.map((item) => jobIf(item, won))])

            const row = (
                await db
                    .select({ updatedAt: run.updatedAt, status: run.status })
                    .from(run)
                    .where(eq(run.id, id))
            )[0]

            return row?.status === to && row.updatedAt === at
        },

        async enqueue(item: NewJob) {
            await driver.atomic([jobIf(item, sql`1 = 1`)])

            return (await db.select({ id: job.id }).from(job).where(eq(job.id, item.id))).length === 1
        },

        async claimJobs(worker: string, limit: number, now: Date) {
            // SQLite has one writer, so a single UPDATE … RETURNING is already exclusive.
            const at = iso(now)
            const lockedUntil = iso(new Date(now.getTime() + 60_000))
            const rows = await db.all<{
                id: string
                type: string
                status: string
                payload: string
                dedupe_key: string | null
            }>(sql`
                UPDATE job SET status = 'running', locked_by = ${worker}, locked_until = ${lockedUntil},
                               attempts = attempts + 1, updated_at = ${at}
                WHERE id IN (
                    SELECT id FROM job
                    WHERE (status = 'pending' AND run_at <= ${at}) OR (status = 'running' AND locked_until < ${at})
                    ORDER BY priority DESC, run_at LIMIT ${limit}
                )
                RETURNING id, type, status, payload, dedupe_key`)

            return rows.map((row) => ({
                ...row,
                payload: JSON.parse(row.payload),
                dedupeKey: row.dedupe_key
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

async function explainConflict(db: SqliteDb, input: NewRun): Promise<CreateRunResult> {
    if (input.lockKey) {
        const holder = (
            await db
                .select(runColumns)
                .from(run)
                .where(and(eq(run.lockKey, input.lockKey), inArray(run.status, [...LOCK_HOLDING_STATUSES])))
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
            .where(and(eq(run.orgId, input.orgId), eq(run.idempotencyKey, input.idempotencyKey ?? '')))
            .limit(1)
    )[0]

    if (existing) {
        return { created: false, reason: 'duplicate', existing: existing as RunRow }
    }

    throw new Error(`Run ${input.id} was not created and no conflicting run explains why`)
}
