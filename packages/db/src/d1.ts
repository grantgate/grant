// SPDX-License-Identifier: Apache-2.0
// Workers edition entry, `@grantgate/db/d1`. Imports no Node API, native driver or filesystem code.
// D1 has no interactive transactions; batch() is its atomic unit (.plan/10 §21). Migrations are applied
// ahead of time with the SQL files in migrations/sqlite (wrangler in the Workers edition, Phase 6).

import { drizzle } from 'drizzle-orm/d1'
import { createSqliteStore, type SqliteDb } from './sqlite-store.ts'
import type { RunStore } from './store.ts'

const changesOf = (result: unknown) =>
    (result as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0

export type { RunStore } from './store.ts'

export function openD1(binding: D1Database): RunStore {
    const db = drizzle(binding)

    return createSqliteStore({
        db: db as unknown as SqliteDb,
        async atomic(statements) {
            if (statements.length === 0) {
                return []
            }

            const queries = statements.map((statement) => statement(db as unknown as SqliteDb))
            const results = await db.batch(queries as unknown as Parameters<typeof db.batch>[0])

            return (results as readonly unknown[]).map(changesOf)
        },
        async close() {}
    })
}
