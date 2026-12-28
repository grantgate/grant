// SPDX-License-Identifier: Apache-2.0
// The writes to a member, which Better Auth makes through its adapter. An organization keeps an owner
// (12 §11.1): the library counts the owners in a step before the one it writes in, so two who leave, or lower
// each other, at once both pass. A member's project roles begin and end with them. So a member is added,
// removed and given a role by the database, each in one step, and every other write to one is refused.

import type { Clock, IdGenerator } from '@grantgate/core'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { APIError } from 'better-auth/api'
import type { AuthDatabase } from './better-auth.ts'

type Database = ReturnType<typeof drizzleAdapter>
type Options = Parameters<Database>[0]
type Adapter = ReturnType<Database>

interface Transacting {
    transaction<R>(run: (tx: unknown) => Promise<R>, config: { isolationLevel: 'read committed' }): Promise<R>
}

/** Whose project roles a write took away, and in which projects. */
export type RolesTaken = Awaited<ReturnType<ReturnType<AuthDatabase['memberWrites']>['add']>>

/** What each write is refused with: the words Better Auth's own routes say. */
export interface OwnerRefusals {
    remove: { code: string; message: string }
    setRole: { code: string; message: string }
}

const isMember = (model: string) => model === 'member' || model === 'auth_member'

/** Refused rather than written past the guard: a shape the library did not use when this was written. */
const unguarded = () => new Error('A member is added, removed and given a role one at a time, by its id')

function idOf(where: ReadonlyArray<{ field: string; value: unknown }>) {
    const [only, ...more] = where

    if (only?.field !== 'id' || typeof only.value !== 'string' || more.length > 0) throw unguarded()

    return only.value
}

/** Better Auth's adapter on `database`, with members written only as this module says. */
export function keepingAnOwner(
    database: AuthDatabase,
    options: {
        refusals: OwnerRefusals
        clock: Clock
        ids: IdGenerator
        /** Called once the write that took the roles has committed. */
        report(taken: RolesTaken): void
    }
): Database {
    const { provider, schema } = database
    const { refusals, clock, ids } = options

    function over(db: unknown, config: Options, report: (taken: RolesTaken) => void): Adapter {
        // Multi-step writes (an organization and its owner, an accepted invitation and its teams) are atomic
        // on Postgres. better-sqlite3 transactions are synchronous and D1 has none, so there they are not.
        const adapter = drizzleAdapter(db as never, { provider, schema, transaction: provider === 'pg' })(
            config
        )
        const { create, update, updateMany, deleteMany, consumeOne, incrementOne } = adapter
        const remove = adapter.delete
        const members = database.memberWrites(db)
        const bulk =
            <Query extends { model: string }, Answer>(write: (query: Query) => Answer) =>
            (query: Query) => {
                if (isMember(query.model)) throw unguarded()
                return write(query)
            }

        // Changed in place: the library knows this object by identity.
        return Object.assign(adapter, {
            async create(query: Parameters<Adapter['create']>[0]) {
                if (!isMember(query.model)) return create(query)

                const data = query.data as Record<string, unknown>
                const { id, organizationId, userId, role, createdAt, ...others } = data
                if (
                    typeof organizationId !== 'string' ||
                    typeof userId !== 'string' ||
                    typeof role !== 'string' ||
                    !(createdAt === undefined || createdAt instanceof Date) ||
                    // An id of the caller's choosing only where they say it is meant.
                    !(id === undefined || (typeof id === 'string' && query.forceAllowId === true)) ||
                    Object.values(others).some((value) => value !== undefined)
                ) {
                    throw unguarded()
                }
                const at = createdAt ?? clock.now()
                const row = { id: id ?? ids.next(), organizationId, userId, role, createdAt: at }
                report(await members.add(row, clock.now()))

                return row
            },
            async delete(query: Parameters<Adapter['delete']>[0]) {
                if (!isMember(query.model)) return remove(query)

                const gone = await members.remove(idOf(query.where), clock.now())
                if (gone === 'last_owner') throw APIError.from('BAD_REQUEST', refusals.remove)
                if (gone) report(gone)
            },
            async update<T>(query: Parameters<Adapter['update']>[0]) {
                if (!isMember(query.model)) return update<T>(query)

                const { role, ...others } = query.update as Record<string, unknown>
                if (typeof role !== 'string' || Object.keys(others).length > 0) throw unguarded()

                const written = await members.setRole(idOf(query.where), role)
                if (written === 'last_owner') throw APIError.from('BAD_REQUEST', refusals.setRole)

                return written as T | null
            },
            updateMany: bulk(updateMany),
            deleteMany: bulk(deleteMany),
            consumeOne: bulk(consumeOne),
            incrementOne: bulk(incrementOne),
            // What runs in a transaction is guarded too, and the guard writes as part of that transaction,
            // on its connection. Read committed, whatever the database's default: see `memberWrites`.
            async transaction<R>(run: (inside: Adapter) => Promise<R>) {
                if (provider !== 'pg') return run(adapter)

                const taken: RolesTaken[] = []
                const result = await (db as Transacting).transaction(
                    (tx) =>
                        run(
                            over(tx, config, (each) => {
                                taken.push(each)
                            })
                        ),
                    { isolationLevel: 'read committed' }
                )
                for (const each of taken) report(each)

                return result
            }
        })
    }

    return (config) => over(database.db, config, options.report)
}
