// SPDX-License-Identifier: Apache-2.0
// Servers that start together on one Postgres migrate it in turn. Needs GRANT_TEST_PG_URL.

import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres'
import { migrate as migratePg } from 'drizzle-orm/node-postgres/migrator'
import { Client } from 'pg'
import { describe, expect, it, vi } from 'vitest'
import { ids } from './harness.fixtures.ts'
import { migrationsFolder, openPg } from './open.ts'

const pgUrl = process.env.GRANT_TEST_PG_URL

/** What a server has waited between its looks at the lock, and what happens at each pause, cut short here. */
const pauses = vi.hoisted(() => ({ waitedMs: 0, after: async () => {} }))
vi.mock('node:timers/promises', async (original) => {
    const actual = await original<typeof import('node:timers/promises')>()
    const setTimeout = async (ms: number) => {
        pauses.waitedMs += ms
        await pauses.after()
        await actual.setTimeout(2)
    }

    return { ...actual, setTimeout }
})

/** A new empty database and a connection to it, both gone after `use`. */
async function withDatabase(use: (url: string, client: Client) => Promise<void>) {
    const name = `grant_in_turn_${ids.next().replaceAll('-', '')}_${process.pid}`
    const admin = new Client({ connectionString: pgUrl })
    const url = new URL(pgUrl as string)

    url.pathname = `/${name}`
    await admin.connect()

    try {
        await admin.query(`CREATE DATABASE ${name}`)
        const client = new Client({ connectionString: url.toString() })

        try {
            await client.connect()
            await use(url.toString(), client)
        } finally {
            await client.end()
            await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
        }
    } finally {
        await admin.end()
    }
}

describe.skipIf(!pgUrl)('servers that start together on Postgres', () => {
    const folders = readdirSync(migrationsFolder('pg')).sort()

    /** Two open it at once. Both start, and each migration was applied once. */
    async function openTogether(url: string, client: Client) {
        const stores = await Promise.all([1, 2].map(() => openPg(url, { onMigrationWait: () => {} })))
        await Promise.all(stores.map((store) => store.close()))

        const applied = await client.query('SELECT name FROM drizzle.__drizzle_migrations ORDER BY name')
        expect(applied.rows.map((row) => row.name)).toEqual(folders)
    }

    it('both start on a new database', () => withDatabase(openTogether))

    it('both start on a database that needs an upgrade', () =>
        withDatabase(async (url, client) => {
            const older = mkdtempSync(join(tmpdir(), 'grant-older-'))
            const [first] = folders as [string]

            try {
                cpSync(join(migrationsFolder('pg'), first), join(older, first), { recursive: true })
                await migratePg(drizzlePg({ client }), { migrationsFolder: older })
                await openTogether(url, client)
            } finally {
                rmSync(older, { recursive: true, force: true })
            }
        }))

    it('warn of a wait once it has lasted 10 s, then every half minute, and say who to look for', () =>
        withDatabase(async (url, client) => {
            // Another session holds the lock, and lets go after 71 s of the server's waiting.
            await client.query('SELECT pg_advisory_lock(7461227002)')
            const warnings: { after: number; message: string }[] = []
            const holders: unknown[] = []
            pauses.waitedMs = 0
            pauses.after = async () => {
                if (pauses.waitedMs !== 71_000) return
                const query = warnings[0]?.message.match(/SELECT pid FROM pg_locks[^;]+/)?.[0]
                holders.push(...(await client.query(query ?? 'SELECT NULL AS pid')).rows)
                await client.query('SELECT pg_advisory_unlock(7461227002)')
            }

            const store = await openPg(url, {
                onMigrationWait: (message) => warnings.push({ after: pauses.waitedMs, message })
            })

            try {
                expect(warnings.map((warning) => warning.after)).toEqual([10_000, 40_000, 70_000])
                expect(warnings[0]?.message).toContain('advisory lock 7461227002')
                // The query in the warning finds the session that holds the lock.
                const self = await client.query('SELECT pg_backend_pid() AS pid')
                expect(holders).toEqual(self.rows)
                // The next server to start does not wait for one that is only running.
                const free = await client.query('SELECT pg_try_advisory_lock(7461227002) AS free')
                expect(free.rows).toEqual([{ free: true }])
            } finally {
                await store.close()
            }
        }))
})
