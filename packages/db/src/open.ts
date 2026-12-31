// SPDX-License-Identifier: Apache-2.0
// Node edition: opening a store on SQLite or Postgres with its migrations applied. Workers use
// `@grantgate/db/d1` instead, which pulls in neither native drivers nor the filesystem.

import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3'
import { migrate as migrateSqlite } from 'drizzle-orm/better-sqlite3/migrator'
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import { createPgApiTokenStore } from './pg-api-token-store.ts'
import { createPgAuditStore } from './pg-audit-store.ts'
import { createPgCardMessageStore } from './pg-card-message-store.ts'
import { createPgConfigStore } from './pg-config-store.ts'
import { createPgConnectionStore } from './pg-connection-store.ts'
import { createPgLegacyShimStore } from './pg-legacy-shim-store.ts'
import { createPgMemberWrites } from './pg-member-writes.ts'
import { migrateInTurn } from './pg-migrate.ts'
import { createPgProjectRoleStore } from './pg-project-role-store.ts'
import { createPgProjectSecretStore } from './pg-project-secret-store.ts'
import { createPgReleaseStore } from './pg-release-store.ts'
import { createPgRunCardStore } from './pg-run-card-store.ts'
import { createPgRunDecisionStore } from './pg-run-decision.ts'
import { createPgRunReadStore } from './pg-run-reads.ts'
import { createPgRunWorkStore } from './pg-run-work.ts'
import { createPgSetupStore } from './pg-setup-store.ts'
import { createPgStore } from './pg-store.ts'
import type { RunDecisionStore } from './run-decision.ts'
import type { RunWorkStore } from './run-work.ts'
import { pgAuthSchema } from './schema/pg-auth.ts'
import { sqliteAuthSchema } from './schema/sqlite-auth.ts'
import { createSqliteApiTokenStore } from './sqlite-api-token-store.ts'
import { createSqliteAuditStore } from './sqlite-audit-store.ts'
import { createSqliteCardMessageStore } from './sqlite-card-message-store.ts'
import { createSqliteConfigStore } from './sqlite-config-store.ts'
import { createSqliteConnectionStore } from './sqlite-connection-store.ts'
import { createSqliteLegacyShimStore } from './sqlite-legacy-shim-store.ts'
import { createSqliteMemberWrites } from './sqlite-member-writes.ts'
import { createSqliteProjectRoleStore } from './sqlite-project-role-store.ts'
import { createSqliteProjectSecretStore } from './sqlite-project-secret-store.ts'
import { createSqliteReleaseStore } from './sqlite-release-store.ts'
import { createSqliteRunCardStore } from './sqlite-run-card-store.ts'
import { createSqliteRunReadStore } from './sqlite-run-reads.ts'
import { createSqliteSetupStore } from './sqlite-setup-store.ts'
import {
    createSqliteStore,
    type SqliteDb,
    type SqliteDriver,
    type SqliteRunDecisionStore
} from './sqlite-store.ts'
import type { GuardedCallbackResultStore, Store } from './store.ts'

/** Absolute path of a migrations folder; fileURLToPath copes with spaces, non-ASCII and Windows drives. */
export const migrationsFolder = (dialect: 'sqlite' | 'pg') =>
    fileURLToPath(new URL(`../migrations/${dialect}`, import.meta.url).href)

const changesOf = (result: unknown) => (result as { changes?: number } | undefined)?.changes ?? 0

/**
 * SQLite opens a database file it may not write for reading only, and says nothing until the first write,
 * which with nothing to migrate comes much later. So one is made here and rolled back: `BEGIN IMMEDIATE`
 * alone is refused for the `-wal` and the `-shm`, but not for the file itself. Anything else is no reason not
 * to start: a lock another process holds for the whole timeout skips the question, and the first write tells.
 */
function refuseReadOnly(client: Database.Database) {
    try {
        client.exec('BEGIN IMMEDIATE')
        client.pragma('user_version = 0')
    } catch (error) {
        if ((error as { code?: string }).code?.startsWith('SQLITE_READONLY')) throw error
    } finally {
        if (client.inTransaction) client.exec('ROLLBACK')
    }
}

/** Node edition with SQLite. WAL lets readers proceed while the single writer works (D-16). */
export function openSqlite(path: string): GuardedCallbackResultStore & Store & SqliteRunDecisionStore {
    const client = new Database(path)

    try {
        client.pragma('journal_mode = WAL')
        client.pragma('foreign_keys = ON')

        const db = drizzleSqlite({ client })
        migrateSqlite(db, { migrationsFolder: migrationsFolder('sqlite') })
        refuseReadOnly(client)

        // The write lock is taken before anything is read: a group that reads first and only then writes is refused
        // outright when another process wrote in between, with no wait for its turn.
        const inOneWrite: typeof db.transaction = (run) => db.transaction(run, { behavior: 'immediate' })
        const driver: SqliteDriver = {
            db: db as unknown as SqliteDb,
            async atomic(statements) {
                const changes: number[] = []

                // better-sqlite3 transactions are synchronous; every statement runs inside BEGIN … COMMIT.
                inOneWrite(() => {
                    for (const statement of statements) {
                        const query = statement(db as unknown as SqliteDb) as { run?: () => unknown }
                        // Builders are lazy and need run(); raw db.run(sql) has already executed.
                        changes.push(changesOf(typeof query?.run === 'function' ? query.run() : query))
                    }
                })

                return changes
            },
            async atomicTaking(take, rest) {
                return inOneWrite(() => {
                    const rows = (take(db as unknown as SqliteDb) as { all(): unknown[] }).all()
                    const changes = rest.map((statement) => {
                        const query = statement(db as unknown as SqliteDb) as { run?: () => unknown }
                        return changesOf(typeof query?.run === 'function' ? query.run() : query)
                    })

                    return { rows, changes }
                })
            },
            async atomicResult(statements, result) {
                return inOneWrite(() => {
                    for (const statement of statements) {
                        const query = statement(db as unknown as SqliteDb) as { run?: () => unknown }
                        query?.run?.()
                    }
                    return db.get<{ changed: unknown }>(result)?.changed
                })
            },
            async atomicRows(statements) {
                return inOneWrite(() =>
                    statements.map((statement) => {
                        const query = statement(db as unknown as SqliteDb) as {
                            all?: () => unknown[]
                        }

                        return query?.all?.() ?? []
                    })
                )
            },
            async close() {
                client.close()
            }
        }

        return {
            ...createSqliteStore(driver),
            ...createSqliteReleaseStore(driver),
            ...createSqliteRunReadStore(driver),
            ...createSqliteConfigStore(driver),
            ...createSqliteSetupStore(driver),
            ...createSqliteApiTokenStore(driver),
            ...createSqliteAuditStore(driver),
            ...createSqliteConnectionStore(driver),
            ...createSqliteCardMessageStore(driver),
            ...createSqliteRunCardStore(driver),
            ...createSqliteProjectRoleStore(driver),
            ...createSqliteProjectSecretStore(driver),
            ...createSqliteLegacyShimStore(driver),
            authDatabase: {
                db,
                provider: 'sqlite',
                schema: sqliteAuthSchema,
                // SQLite transactions are not held open across an await: there is none to be part of.
                memberWrites: () => createSqliteMemberWrites(driver)
            }
        }
    } catch (error) {
        client.close()
        throw error
    }
}

export interface PgOptions {
    /** Called when an idle pooled connection fails (for example the server restarts). Defaults to console.error. */
    onError?: (error: Error) => void
    /**
     * Called once this server has waited 10 s for another one to migrate the database, and every half minute
     * after that. Defaults to console.warn.
     */
    onMigrationWait?: (message: string) => void
}

/** Node edition with Postgres, for multiple replicas. */
export async function openPg(
    url: string,
    {
        onError = (error) => console.error('postgres pool error', error),
        onMigrationWait = (message) => console.warn(message)
    }: PgOptions = {}
): Promise<GuardedCallbackResultStore & Store & RunDecisionStore & RunWorkStore> {
    const pool = new Pool({ connectionString: url, max: 10 })

    // Without a listener, an error on an idle client is an unhandled 'error' event and kills the process.
    pool.on('error', onError)

    try {
        const db = drizzlePg({ client: pool })
        await migrateInTurn(db, migrationsFolder('pg'), onMigrationWait)

        return {
            ...createPgStore(db),
            ...createPgRunDecisionStore(db),
            ...createPgRunWorkStore(db),
            ...createPgReleaseStore(db),
            ...createPgRunReadStore(db),
            ...createPgConfigStore(db),
            ...createPgSetupStore(db),
            ...createPgApiTokenStore(db),
            ...createPgAuditStore(db),
            ...createPgConnectionStore(db),
            ...createPgCardMessageStore(db),
            ...createPgRunCardStore(db),
            ...createPgProjectRoleStore(db),
            ...createPgProjectSecretStore(db),
            ...createPgLegacyShimStore(db),
            authDatabase: {
                db,
                provider: 'pg',
                schema: pgAuthSchema,
                memberWrites: (on) => createPgMemberWrites(on as typeof db)
            }
        }
    } catch (error) {
        await pool.end()
        throw error
    }
}
