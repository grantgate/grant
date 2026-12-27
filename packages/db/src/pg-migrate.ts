// SPDX-License-Identifier: Apache-2.0
// Applying the migrations to Postgres, one server at a time (D-09.10).

import { setTimeout as sleep } from 'node:timers/promises'
import { sql } from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'

/** The advisory lock a server holds while it migrates (09 §6.2). Constant: never change it. */
const MIGRATION_LOCK = 7461227002

const POLL_MS = 500
/** Servers that only start together wait a moment: a wait is worth a warning once it has lasted 10 s. */
const POLLS_BEFORE_WARNING = 20
/** And one more every half minute that it goes on. */
const POLLS_BETWEEN_WARNINGS = 60

/** Who holds the lock, in this database: `pg_locks` shows a 64-bit key in two halves. */
const HOLDER = `SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND classid = ${Math.floor(MIGRATION_LOCK / 2 ** 32)} AND objid = ${MIGRATION_LOCK % 2 ** 32} AND objsubid = 1 AND granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`

const WAITING = `waiting for another server to finish migrating the database (Postgres advisory lock ${MIGRATION_LOCK}). This server goes on by itself. If no other server is starting, something else holds the lock: find it, connected to Grant's database, with ${HOLDER}; then end it with SELECT pg_terminate_backend(<pid>)`

/**
 * Applies the migrations in `migrationsFolder`, after any other server that is applying them.
 *
 * The lock belongs to a transaction around the one the migrator applies them in: it goes with the commit,
 * when the next server can read what was applied, and with a lost connection. A lock taken for the session
 * could stay behind a pooler that gives each transaction another session. It is asked for and not waited
 * for, so a waiting server runs no long statement that a time limit of the database would end.
 */
export async function migrateInTurn(
    db: NodePgDatabase,
    migrationsFolder: string,
    onWait: (message: string) => void
) {
    for (let poll = 0; ; poll++) {
        const migrated = await db.transaction(
            async (tx) => {
                const lock = await tx.execute<{ held: boolean }>(
                    sql`SELECT pg_try_advisory_xact_lock(${MIGRATION_LOCK}::bigint) AS held`
                )
                if (!lock.rows[0]?.held) return false
                // The migrator's own transaction becomes a savepoint of this one.
                await migrate(tx as unknown as NodePgDatabase, { migrationsFolder })
                return true
            },
            // What the server before it applied must be seen, whatever the database's default is.
            { isolationLevel: 'read committed' }
        )

        if (migrated) return
        const late = poll - POLLS_BEFORE_WARNING
        if (late >= 0 && late % POLLS_BETWEEN_WARNINGS === 0) onWait(WAITING)
        await sleep(POLL_MS)
    }
}
