// SPDX-License-Identifier: Apache-2.0
// An organization keeps an owner (12 §11.1). Better Auth counts the owners in a step before the one it writes
// in, so two who leave, or lower each other, at once both pass. Every removal and role change writes a member
// through its adapter, so those two writes are handed to the database, which counts and writes in one step.

import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { APIError } from 'better-auth/api'
import type { AuthDatabase } from './better-auth.ts'

type Database = ReturnType<typeof drizzleAdapter>
type Options = Parameters<Database>[0]
type Adapter = ReturnType<Database>

interface Transacting {
    transaction<R>(run: (tx: unknown) => Promise<R>, config: { isolationLevel: 'read committed' }): Promise<R>
}

/** What each write is refused with: the words Better Auth's own routes say. */
export interface OwnerRefusals {
    remove: { code: string; message: string }
    setRole: { code: string; message: string }
}

/** A member is written by its id and nothing else: another shape is refused rather than written unguarded. */
function idOf(where: ReadonlyArray<{ field: string; value: unknown }>) {
    const [only, ...more] = where

    if (only?.field !== 'id' || typeof only.value !== 'string' || more.length > 0) {
        throw new Error('A member is written by its id alone')
    }
    return only.value
}

/** Better Auth's adapter on `database`, with a member removed or lowered only where an owner is left. */
export function keepingAnOwner(database: AuthDatabase, refusals: OwnerRefusals): Database {
    const { provider, schema } = database

    function over(db: unknown, options: Options): Adapter {
        // Multi-step writes (an organization and its owner, an accepted invitation and its teams) are atomic
        // on Postgres. better-sqlite3 transactions are synchronous and D1 has none, so there they are not.
        const adapter = drizzleAdapter(db as never, { provider, schema, transaction: provider === 'pg' })(
            options
        )
        const { delete: remove, update } = adapter
        const members = database.memberWrites(db)

        // Changed in place: the library knows this object by identity.
        return Object.assign(adapter, {
            async delete(query: Parameters<Adapter['delete']>[0]) {
                if (query.model !== 'member') return remove(query)

                if ((await members.remove(idOf(query.where))) === 'last_owner') {
                    throw APIError.from('BAD_REQUEST', refusals.remove)
                }
            },
            async update<T>(query: Parameters<Adapter['update']>[0]) {
                const { role } = query.update as { role?: unknown }
                if (query.model !== 'member' || typeof role !== 'string') return update<T>(query)

                const written = await members.setRole(idOf(query.where), role)
                if (written === 'last_owner') throw APIError.from('BAD_REQUEST', refusals.setRole)

                return written as T | null
            },
            // What runs in a transaction is guarded too, and the guard writes as part of that transaction,
            // on its connection. Read committed, whatever the database's default: see `memberWrites`.
            transaction: <R>(run: (inside: Adapter) => Promise<R>) =>
                provider === 'pg'
                    ? (db as Transacting).transaction((tx) => run(over(tx, options)), {
                          isolationLevel: 'read committed'
                      })
                    : run(adapter)
        })
    }

    return (options) => over(database.db, options)
}
