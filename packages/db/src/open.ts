// SPDX-License-Identifier: Apache-2.0
// Opening a store per edition, with its migrations applied.

import Database from 'better-sqlite3'
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3'
import { migrate as migrateSqlite } from 'drizzle-orm/better-sqlite3/migrator'
import { drizzle as drizzleD1 } from 'drizzle-orm/d1'
import { migrate as migrateD1 } from 'drizzle-orm/d1/migrator'
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres'
import { migrate as migratePg } from 'drizzle-orm/node-postgres/migrator'
import { Pool } from 'pg'
import { createPgStore } from './pg-store.ts'
import { createSqliteStore, type SqliteDb } from './sqlite-store.ts'
import type { RunStore } from './store.ts'

const migrations = (dialect: 'sqlite' | 'pg') => new URL(`../migrations/${dialect}`, import.meta.url).pathname

/** Node edition with SQLite. WAL lets readers proceed while the single writer works (D-16). */
export function openSqlite(path: string): RunStore {
    const client = new Database(path)
    client.pragma('journal_mode = WAL')
    client.pragma('foreign_keys = ON')

    const db = drizzleSqlite({ client })
    migrateSqlite(db, { migrationsFolder: migrations('sqlite') })

    return createSqliteStore({
        db: db as unknown as SqliteDb,
        async atomic(statements) {
            // better-sqlite3 transactions are synchronous; every statement runs inside BEGIN … COMMIT.
            db.transaction(() => {
                for (const statement of statements) {
                    const query = statement(db as unknown as SqliteDb) as { run?: () => unknown }

                    // Builders are lazy and need run(); raw db.run(sql) has already executed.
                    if (typeof query?.run === 'function') {
                        query.run()
                    }
                }
            })
        },
        async close() {
            client.close()
        }
    })
}

/** Workers edition. D1 has no interactive transactions; batch() is its atomic unit (.plan/10 §21). */
export async function openD1(binding: D1Database): Promise<RunStore> {
    const db = drizzleD1(binding)
    await migrateD1(db, { migrationsFolder: migrations('sqlite') })

    return createSqliteStore({
        db: db as unknown as SqliteDb,
        async atomic(statements) {
            if (statements.length > 0) {
                const queries = statements.map((statement) => statement(db as unknown as SqliteDb))
                await db.batch(queries as unknown as Parameters<typeof db.batch>[0])
            }
        },
        async close() {}
    })
}

/** Node edition with Postgres, for multiple replicas. */
export async function openPg(url: string): Promise<RunStore> {
    const db = drizzlePg({ client: new Pool({ connectionString: url, max: 10 }) })
    await migratePg(db, { migrationsFolder: migrations('pg') })

    return createPgStore(db)
}
