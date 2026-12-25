// SPDX-License-Identifier: Apache-2.0
// Test harness shared by the repository contract tests: the same scenarios run on SQLite, D1 and Postgres.
// Postgres runs when GRANT_TEST_PG_URL points at a server where the user may create databases. Time and
// ids come from a fixed Clock and a sequential IdGenerator, so failures replay exactly.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Clock, IdGenerator } from '@grantgate/core'
import { Miniflare } from 'miniflare'
import { Client } from 'pg'
import { expect, it } from 'vitest'
import { openD1 } from './d1.ts'
import { migrationsFolder, openPg, openSqlite } from './open.ts'
import type { Store } from './store.ts'

export const ids: IdGenerator = (() => {
    let next = 0

    // Sequential, and different in the leading digits as UUIDv7 ids are (their timestamp and sequence come
    // first), so ids derived from a seed's prefix do not collide.
    return {
        next: () => {
            const hex = (++next).toString(16)

            return `${hex.padStart(8, '0')}-0000-7000-8000-${hex.padStart(12, '0')}`
        }
    }
})()

export const clock = (() => {
    let at = Date.parse('2026-12-07T00:00:00.000Z')

    return {
        now: () => new Date(at),
        advance: (ms: number) => {
            at += ms
        }
    } satisfies Clock & { advance(ms: number): void }
})()

export interface Harness {
    open(): Promise<Store>
    dispose(): Promise<void>
}

/** Applies migrations/sqlite to a D1 binding, the way wrangler does before a Worker starts. */
async function migrateD1(binding: D1Database) {
    const folder = migrationsFolder('sqlite')

    for (const name of readdirSync(folder).sort()) {
        const statements = readFileSync(join(folder, name, 'migration.sql'), 'utf8')
            .split('--> statement-breakpoint')
            .map((statement) => statement.trim())
            .filter(Boolean)

        await binding.batch(statements.map((statement) => binding.prepare(statement)))
    }
}

function sqliteHarness(): Harness {
    const dir = mkdtempSync(join(tmpdir(), 'grant-db-'))

    return {
        open: async () => openSqlite(join(dir, 'grant.db')),
        dispose: async () => rmSync(dir, { recursive: true, force: true })
    }
}

/**
 * Miniflare's test proxy runs a synchronous call such as `prepare()` on a helper thread: this thread blocks
 * in `Atomics.wait` until the helper stores 1 and then notifies. Under load this thread can see the 1 before
 * the notify has run. The late notify then wakes the next call while it has no answer yet: the proxy fails
 * its `message?.id === id` assertion, and every later call reads the answer of the call before it.
 * So a waiter that is woken with the value unchanged has nothing to read, and goes back to sleep.
 */
function ignoreLateNotifies() {
    const wait = Atomics.wait

    Atomics.wait = ((array: Int32Array, index: number, value: number, timeout?: number) => {
        let result = wait(array, index, value, timeout)

        while (result === 'ok' && timeout === undefined && Atomics.load(array, index) === value) {
            result = wait(array, index, value, timeout)
        }

        return result
    }) as typeof Atomics.wait
}

ignoreLateNotifies()

function d1Harness(): Harness {
    const mf = new Miniflare({
        modules: true,
        script: 'export default { fetch() { return new Response("") } }',
        d1Databases: { DB: ids.next() }
    })

    return {
        async open() {
            const binding = await mf.getD1Database('DB')
            await migrateD1(binding)

            return openD1(binding)
        },
        dispose: () => mf.dispose()
    }
}

function pgHarness(adminUrl: string): Harness {
    const name = `grant_test_${ids.next().replaceAll('-', '')}_${process.pid}`
    const admin = () => new Client({ connectionString: adminUrl })
    const url = new URL(adminUrl)
    url.pathname = `/${name}`

    return {
        async open() {
            const client = admin()
            await client.connect()
            await client.query(`CREATE DATABASE ${name}`)
            await client.end()

            return openPg(url.toString())
        },
        async dispose() {
            const client = admin()
            await client.connect()
            await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
            await client.end()
        }
    }
}

export const harnesses: [string, () => Harness][] = [
    ['sqlite', sqliteHarness],
    ['d1', d1Harness]
]
const pgUrl = process.env.GRANT_TEST_PG_URL

// The CI contract job sets this, so a missing database fails the job instead of skipping the suite.
if (process.env.GRANT_REQUIRE_PG && !pgUrl) {
    throw new Error('GRANT_REQUIRE_PG is set but GRANT_TEST_PG_URL is not: the Postgres suite would not run.')
}

if (pgUrl) {
    harnesses.push(['postgres', () => pgHarness(pgUrl)])
} else if (!/\.(sqlite|d1)\.contract\.test\.ts$/.test(expect.getState().testPath ?? '')) {
    // A file of one other database leaves the notice to its Postgres sibling, so a suite says it once.
    it.skip('postgres (set GRANT_TEST_PG_URL to run)', () => {})
}
