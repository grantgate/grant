// SPDX-License-Identifier: Apache-2.0
// RunCardScanStore on SQLite, shared by better-sqlite3 and D1 (.plan/10 §10.1). Nothing here may import Node
// APIs: the D1 entry bundles this file for Workers.

import { sql } from 'drizzle-orm'
import { RUN_CARDS_SINCE, type RunCardScanStore } from './run-card-store.ts'
import { databaseClock } from './sqlite-run-guards.ts'
import { jobIf, type SqliteDriver } from './sqlite-store.ts'
import { databaseDate } from './store.ts'

export function createSqliteRunCardStore(driver: SqliteDriver): RunCardScanStore {
    const { db } = driver

    return {
        async runCardsSince() {
            await db.run(sql`
                INSERT INTO instance_setting (key, value, updated_at)
                VALUES (${RUN_CARDS_SINCE}, CAST((${databaseClock}) AS TEXT),
                        strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                ON CONFLICT (key) DO NOTHING`)
            const [row] = await db.all<{ since: number }>(sql`
                SELECT CAST(value AS INTEGER) AS since FROM instance_setting WHERE key = ${RUN_CARDS_SINCE}`)

            return databaseDate(row?.since)
        },

        async listDueRunCards({ after, limit }) {
            const news = sql`COALESCE(finished_at, started_at, updated_at)`
            const past = after
                ? sql`AND (${news}, id) < (${after.newsAt.toISOString()}, ${after.runId})`
                : sql``
            const rows = await db.all<{ id: string; orgId: string; version: number; newsAt: string }>(sql`
                SELECT id, org_id AS orgId, version, ${news} AS newsAt
                FROM run WHERE card_version < version ${past} ORDER BY newsAt DESC, id DESC LIMIT ${limit}`)

            return rows.map((row) => ({
                orgId: row.orgId,
                runId: row.id,
                version: row.version,
                newsAt: new Date(row.newsAt)
            }))
        },

        async markRunCard({ orgId, runId, version }, job) {
            const due = sql`id = ${runId} AND org_id = ${orgId} AND card_version < ${version}`
            const changes = await driver.atomic([
                // Before the mark, on the same condition: queued exactly when this write is the one that marks.
                ...(job ? [jobIf(job, sql`EXISTS (SELECT 1 FROM run WHERE ${due})`)] : []),
                (tx) => tx.run(sql`UPDATE run SET card_version = ${version} WHERE ${due}`)
            ])

            return changes.at(-1) === 1
        }
    }
}
