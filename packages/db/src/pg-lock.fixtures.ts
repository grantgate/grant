// SPDX-License-Identifier: Apache-2.0
// For PostgreSQL contract tests that prove a write waits for a lock: connections of their own, the wait
// confirmed with pg_blocking_pids, and cleanup. Call inside a describe block: it registers an afterEach.

import { drizzle } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'
import { afterEach, expect, vi } from 'vitest'
import type { PgDb } from './pg-store.ts'

export function lockWaits(pool: () => PgDb['$client']) {
    const clients: PoolClient[] = []
    const writes: Promise<unknown>[] = []

    /** A connection of its own, on which no statement waits forever, and a database that writes on it. */
    async function connect(defaultIsolation?: 'repeatable read') {
        const client = await pool().connect()
        try {
            await client.query("SET statement_timeout = '10s'")
            if (defaultIsolation) {
                await client.query(`SET default_transaction_isolation = '${defaultIsolation}'`)
            }
            const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
            const db = drizzle({ client }) as unknown as PgDb
            clients.push(client)
            return { client, pid: rows[0]?.pid ?? 0, db }
        } catch (error) {
            client.release(true)
            throw error
        }
    }

    // The first connection of a test holds the lock: roll it back first, so what it blocked can end.
    afterEach(async function cleanUp() {
        const opened = clients.splice(0)
        const pending = writes.splice(0)
        try {
            await opened[0]?.query('ROLLBACK')
            await Promise.allSettled(pending)
        } finally {
            for (const client of opened) client.release(true)
        }
    })

    /** A write that is to wait: `waitsFor` watches it, and cleanup lets it end. */
    function start<T>(write: Promise<T>) {
        writes.push(write)
        return write
    }

    /** Returns once `waiter` waits for `holder`. Fails at once if a started write ends instead. */
    async function waitsFor(waiter: number, holder: number) {
        let ended = false
        const early = writes.map((write) =>
            write
                .finally(() => {
                    ended = true
                })
                .then((answer) => {
                    throw new Error(`A write ended instead of waiting: ${JSON.stringify(answer)}`)
                })
        )
        const blocked = vi.waitFor(
            async () => {
                if (ended) return
                const { rows } = await pool().query<{ waits: boolean }>(
                    'SELECT $2::integer = ANY(pg_blocking_pids($1::integer)) AS waits',
                    [waiter, holder]
                )
                expect(rows[0]?.waits).toBe(true)
            },
            { timeout: 10_000, interval: 10 }
        )
        await Promise.race([...early, blocked])
    }

    /** Holds a project's run lock in an open transaction, by the key the writers use. */
    async function holdRunLock({ client }: { client: PoolClient }, projectId: string) {
        await client.query('BEGIN')
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`run:${projectId}`])
    }

    return { connect, start, waitsFor, holdRunLock }
}
