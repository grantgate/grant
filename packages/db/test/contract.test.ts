// SPDX-License-Identifier: Apache-2.0
// Repository contract (.plan/09 §24): the same scenarios on SQLite, D1 and Postgres.
// Postgres runs when GRANT_TEST_PG_URL points at a server where the user may create databases.

import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Miniflare } from 'miniflare'
import { Client } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { openD1, openPg, openSqlite } from '../src/open.ts'
import type { NewJob, NewRun, RunStore } from '../src/store.ts'

interface Harness {
    open(): Promise<RunStore>
    dispose(): Promise<void>
}

function sqliteHarness(): Harness {
    const dir = mkdtempSync(join(tmpdir(), 'grant-db-'))

    return {
        open: async () => openSqlite(join(dir, 'grant.db')),
        dispose: async () => rmSync(dir, { recursive: true, force: true })
    }
}

function d1Harness(): Harness {
    const mf = new Miniflare({
        modules: true,
        script: 'export default { fetch() { return new Response("") } }',
        d1Databases: { DB: randomUUID() }
    })

    return {
        open: async () => openD1(await mf.getD1Database('DB')),
        dispose: () => mf.dispose()
    }
}

function pgHarness(adminUrl: string): Harness {
    const name = `grant_test_${randomUUID().replaceAll('-', '')}`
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

const harnesses: [string, () => Harness][] = [
    ['sqlite', sqliteHarness],
    ['d1', d1Harness]
]
const pgUrl = process.env.GRANT_TEST_PG_URL

if (pgUrl) {
    harnesses.push(['postgres', () => pgHarness(pgUrl)])
} else {
    it.skip('postgres (set GRANT_TEST_PG_URL to run)', () => {})
}

const ids = { org: randomUUID(), project: randomUUID(), release: randomUUID() }
let number = 0

function newRun(overrides: Partial<NewRun> = {}): NewRun {
    number += 1

    return {
        id: randomUUID(),
        orgId: ids.org,
        projectId: ids.project,
        number,
        actionId: 'ota',
        releaseId: ids.release,
        environmentId: 'production',
        lockKey: `${ids.project}:ship:r:${ids.release}`,
        status: 'queued',
        actorId: 'alice',
        source: 'web',
        now: new Date(),
        ...overrides
    }
}

const dispatchJob = (runId: string): NewJob => ({
    id: randomUUID(),
    orgId: ids.org,
    type: 'run.dispatch',
    payload: { runId },
    priority: 10,
    runAt: new Date()
})

describe.each(harnesses)('RunStore on %s', (_name, make) => {
    let harness: Harness
    let store: RunStore

    beforeAll(async () => {
        harness = make()
        store = await harness.open()
    })

    afterAll(async () => {
        await store.close()
        await harness.dispose()
    })

    it('creates a run and its dispatch job together', async () => {
        const run = newRun({ lockKey: `${randomUUID()}:ship` })
        const result = await store.createRun(run, [dispatchJob(run.id)])

        expect(result).toEqual({ created: true })
        expect(
            (await store.listJobs()).filter((job) => (job.payload as { runId: string }).runId === run.id)
        ).toHaveLength(1)
    })

    it('rolls the run back when one of its jobs cannot be written', async () => {
        const run = newRun({ lockKey: `${randomUUID()}:ship` })
        const broken = { ...dispatchJob(run.id), type: null as unknown as string }

        await expect(store.createRun(run, [dispatchJob(run.id), broken])).rejects.toThrow()
        expect(await store.getRun(run.id)).toBeUndefined()
        expect(
            (await store.listJobs()).some((job) => (job.payload as { runId: string }).runId === run.id)
        ).toBe(false)
    })

    it('refuses a second run on a held lock, names the holder, and writes no job for the loser', async () => {
        const lockKey = `${randomUUID()}:ship`
        const first = newRun({ lockKey, actorId: 'alice' })
        const second = newRun({ lockKey, actorId: 'bob', actionId: 'native' })

        await store.createRun(first, [dispatchJob(first.id)])
        const result = await store.createRun(second, [dispatchJob(second.id)])

        expect(result).toMatchObject({
            created: false,
            reason: 'locked',
            holder: { id: first.id, actorId: 'alice' }
        })
        expect(await store.getRun(second.id)).toBeUndefined()
        expect(
            (await store.listJobs()).some((job) => (job.payload as { runId: string }).runId === second.id)
        ).toBe(false)
    })

    it('lets exactly one of many simultaneous presses win', async () => {
        const lockKey = `${randomUUID()}:ship`
        const presses = Array.from({ length: 8 }, (_, index) => newRun({ lockKey, actorId: `user-${index}` }))
        const results = await Promise.all(presses.map((run) => store.createRun(run, [dispatchJob(run.id)])))
        const winners = presses.filter((_, index) => results[index]?.created)
        const jobs = (await store.listJobs()).filter((job) =>
            presses.some((run) => run.id === (job.payload as { runId: string }).runId)
        )

        expect(winners).toHaveLength(1)
        expect(jobs).toHaveLength(1)
        expect((jobs[0]?.payload as { runId?: string } | undefined)?.runId).toBe(winners[0]?.id)
    })

    it('releases the lock when the run finishes or its dispatch fails', async () => {
        const lockKey = `${randomUUID()}:ship`
        const first = newRun({ lockKey })

        await store.createRun(first)
        await store.transition({ id: first.id, from: ['queued'], to: 'running', now: new Date() })
        await store.transition({ id: first.id, from: ['running'], to: 'succeeded', now: new Date() })

        const second = newRun({ lockKey })
        expect(await store.createRun(second)).toEqual({ created: true })

        await store.transition({ id: second.id, from: ['queued'], to: 'dispatch_failed', now: new Date() })
        expect(await store.createRun(newRun({ lockKey }))).toEqual({ created: true })
    })

    it('never locks actions with scope none', async () => {
        expect(await store.createRun(newRun({ lockKey: null }))).toEqual({ created: true })
        expect(await store.createRun(newRun({ lockKey: null }))).toEqual({ created: true })
    })

    it('returns the earlier run for a repeated idempotency key', async () => {
        const key = randomUUID()
        const first = newRun({ lockKey: null, idempotencyKey: key })

        await store.createRun(first)
        expect(await store.createRun(newRun({ lockKey: null, idempotencyKey: key }))).toMatchObject({
            created: false,
            reason: 'duplicate',
            existing: { id: first.id }
        })
    })

    it('lets only one of two racing transitions win, and writes only the winner side effects', async () => {
        const run = newRun({ lockKey: null })
        await store.createRun(run)

        const notify = () => ({ ...dispatchJob(run.id), type: 'notify.card' })
        const [a, b] = [notify(), notify()]
        const results = await Promise.all([
            store.transition({ id: run.id, from: ['queued'], to: 'running', now: new Date() }, [a]),
            store.transition({ id: run.id, from: ['queued'], to: 'running', now: new Date(Date.now() + 1) }, [
                b
            ])
        ])
        const written = (await store.listJobs()).filter((job) => job.id === a.id || job.id === b.id)

        expect(results.filter(Boolean)).toHaveLength(1)
        expect(written).toHaveLength(1)
        expect((await store.getRun(run.id))?.status).toBe('running')
    })

    it('dedupes open jobs by key', async () => {
        const dedupeKey = `notify:${randomUUID()}`

        expect(await store.enqueue({ ...dispatchJob(randomUUID()), type: 'notify.card', dedupeKey })).toBe(
            true
        )
        expect(await store.enqueue({ ...dispatchJob(randomUUID()), type: 'notify.card', dedupeKey })).toBe(
            false
        )
    })

    it('never hands the same job to two workers', async () => {
        for (let index = 0; index < 6; index += 1) {
            await store.enqueue({ ...dispatchJob(randomUUID()), type: 'reconcile' })
        }

        const now = new Date(Date.now() + 1000)
        const [first, second] = await Promise.all([
            store.claimJobs('w1', 50, now),
            store.claimJobs('w2', 50, now)
        ])
        const claimed = [...first, ...second].map((job) => job.id)

        expect(new Set(claimed).size).toBe(claimed.length)
        expect(claimed.length).toBeGreaterThanOrEqual(6)
    })
})
