// SPDX-License-Identifier: Apache-2.0
// RunCardScanStore on Postgres (.plan/10 §10.1).

import { sql } from 'drizzle-orm'
import { insertJob, type PgDb } from './pg-store.ts'
import { RUN_CARDS_SINCE, type RunCardScanStore } from './run-card-store.ts'
import { databaseDate } from './store.ts'

export function createPgRunCardStore(db: PgDb): RunCardScanStore {
    return {
        async runCardsSince() {
            await db.execute(sql`
                INSERT INTO instance_setting (key, value, updated_at)
                VALUES (${RUN_CARDS_SINCE},
                        to_jsonb((EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint), clock_timestamp())
                ON CONFLICT (key) DO NOTHING`)
            const found = await db.execute<{ since: string }>(sql`
                SELECT value #>> '{}' AS since FROM instance_setting WHERE key = ${RUN_CARDS_SINCE}`)

            return databaseDate(Number(found.rows[0]?.since))
        },

        async listDueRunCards({ after, limit }) {
            // To the millisecond, which is what the one paging from a row can say of it.
            const news = sql`date_trunc('milliseconds', COALESCE(finished_at, started_at, updated_at))`
            const past = after
                ? sql`AND (${news}, id) < (${after.newsAt.toISOString()}::timestamptz, ${after.runId}::uuid)`
                : sql``
            const found = await db.execute<{
                id: string
                orgId: string
                version: number
                newsAt: string | Date
            }>(sql`
                SELECT id, org_id AS "orgId", version, ${news} AS "newsAt"
                FROM run WHERE card_version < version ${past} ORDER BY "newsAt" DESC, id DESC LIMIT ${limit}`)

            return found.rows.map((row) => ({
                orgId: row.orgId,
                runId: row.id,
                version: row.version,
                newsAt: new Date(row.newsAt)
            }))
        },

        async markRunCard({ orgId, runId, version }, job) {
            return db.transaction(async (tx) => {
                // A server marking the same run at once waits here, and then finds it marked.
                const marked = await tx.execute<never>(sql`
                    UPDATE run SET card_version = ${version}
                    WHERE id = ${runId}::uuid AND org_id = ${orgId}::uuid AND card_version < ${version}`)

                if (marked.rowCount !== 1) return false
                if (job) await insertJob(tx, job)

                return true
            })
        }
    }
}
