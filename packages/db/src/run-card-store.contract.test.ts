// SPDX-License-Identifier: Apache-2.0
// The scan for run cards: the same scenarios on SQLite, D1 and Postgres.

import { type SQL, sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import type { PgDb } from './pg-store.ts'
import type { DueRunCard } from './run-card-store.ts'
import type { SqliteDb } from './sqlite-store.ts'
import type { NewJob, Store } from './store.ts'

describe.each(harnesses)('runs to put on cards on %s', (_dialect, make) => {
    let harness: Harness
    let store: Store
    let orgId: string
    let projectId: string
    let releaseId: string

    const execute = async (statement: SQL) => {
        const { db, provider } = store.authDatabase
        await (provider === 'pg' ? (db as PgDb).execute(statement) : (db as SqliteDb).run(statement))
    }
    const now = () => clock.now().toISOString()

    const run = async () => {
        const id = ids.next()
        clock.advance(1_000)
        expect(
            await store.createRun({
                id,
                orgId,
                projectId,
                releaseId,
                actionId: 'ship',
                environmentId: null,
                status: 'awaiting_approval',
                actorId: `user:${ids.next()}`,
                source: 'web',
                lockKey: null,
                envKey: null,
                envExclusive: false,
                now: clock.now()
            })
        ).toMatchObject({ created: true })
        return id
    }

    /** The test’s own runs that are due: those of earlier tests may be too. */
    const due = async () =>
        (await store.listDueRunCards({ limit: 1000 })).filter((each) => each.orgId === orgId)
    const changed = (runId: string) => execute(sql`UPDATE run SET version = version + 1 WHERE id = ${runId}`)
    const job = (runId: string): NewJob => ({
        id: ids.next(),
        orgId,
        type: 'notify.run_card',
        payload: { runId },
        runAt: clock.now()
    })
    const jobsOf = async (runId: string) =>
        (await store.listJobs()).filter(({ payload }) => (payload as { runId?: string }).runId === runId)

    beforeAll(async () => {
        harness = make()
        store = await harness.open()
    })
    afterAll(async () => {
        try {
            await store?.close()
        } finally {
            await harness?.dispose()
        }
    })
    beforeEach(async () => {
        orgId = ids.next()
        projectId = ids.next()
        releaseId = ids.next()
        await execute(sql`INSERT INTO auth_organization (id, name, slug, created_at)
            VALUES (${orgId}, 'Acme', ${orgId}, ${now()})`)
        await store.createProject({
            id: projectId,
            orgId,
            slug: `web-${projectId}`,
            name: 'Web',
            now: clock.now()
        })
        await execute(sql`INSERT INTO release
            (id, org_id, project_id, release_type_id, tag, version, version_sort, commit_sha, status, source,
             revision, config_revision_id, announced_by, created_at, updated_at)
            VALUES (${releaseId}, ${orgId}, ${projectId}, 'app', 'v1.4.0', '{"raw":"1.4.0"}', 'a', 'abc123',
                    'ready', 'api', 1, ${ids.next()}, 'token:t', ${now()}, ${now()})`)
    })

    it('says since when by the database’s clock, the same every time', async () => {
        const since = await store.runCardsSince()

        expect(await store.runCardsSince()).toEqual(since)
        // This database's clock is the test machine's, or close to it.
        expect(Math.abs(since.getTime() - Date.now())).toBeLessThan(10 * 60_000)
    })

    it('lists the runs not looked at, each with when its news happened', async () => {
        const waiting = await run()
        const running = await run()
        const ended = await run()
        const started = '2026-03-01T10:00:00.000Z'
        const finished = '2026-03-01T11:00:00.000Z'
        await execute(sql`UPDATE run SET status = 'running', started_at = ${started} WHERE id = ${running}`)
        await execute(sql`UPDATE run SET status = 'succeeded', started_at = ${started},
            finished_at = ${finished} WHERE id = ${ended}`)

        expect(await due()).toHaveLength(3)
        expect(await due()).toEqual(
            expect.arrayContaining([
                { orgId, runId: waiting, version: 1, newsAt: expect.any(Date) },
                { orgId, runId: running, version: 1, newsAt: new Date(started) },
                { orgId, runId: ended, version: 1, newsAt: new Date(finished) }
            ])
        )
    })

    it('takes them in pages, the newest news first, losing and repeating none', async () => {
        const runs = [await run(), await run(), await run(), await run()]
        // Two with the same news, and one older than the rest, however late it was made.
        const at = (runId: string | undefined, time: string) =>
            execute(sql`UPDATE run SET finished_at = ${time} WHERE id = ${runId}`)
        await at(runs[0], '2999-03-01T10:00:00.000Z')
        await at(runs[1], '2999-03-01T11:00:00.000Z')
        await at(runs[2], '2999-03-01T11:00:00.000Z')
        await at(runs[3], '2000-03-01T09:00:00.000Z')
        const seen: string[] = []
        let after: DueRunCard | undefined

        for (;;) {
            const [next] = await store.listDueRunCards({ ...(after && { after }), limit: 1 })
            if (!next) break
            seen.push(next.runId)
            after = next
        }

        const mine = seen.filter((id) => runs.includes(id))
        expect(mine).toEqual([runs[2], runs[1], runs[0], runs[3]])
        expect(new Set(seen).size).toBe(seen.length)
    })

    it('marks a version once, and queues its job with the mark', async () => {
        const runId = await run()
        const card = { orgId, runId, version: 1 }

        expect(await store.markRunCard(card, job(runId))).toBe(true)
        expect(await store.markRunCard(card, job(runId))).toBe(false)

        expect(await jobsOf(runId)).toHaveLength(1)
        expect(await due()).toEqual([])
    })

    it('marks without a job', async () => {
        const runId = await run()

        expect(await store.markRunCard({ orgId, runId, version: 1 }, null)).toBe(true)

        expect(await jobsOf(runId)).toEqual([])
        expect(await due()).toEqual([])
    })

    it('leaves a change made after the version was read due', async () => {
        const runId = await run()
        await changed(runId)

        expect(await store.markRunCard({ orgId, runId, version: 1 }, job(runId))).toBe(true)

        expect(await due()).toMatchObject([{ runId, version: 2 }])
    })

    it('queues one job when two servers mark at once', async () => {
        const runId = await run()
        const card = { orgId, runId, version: 1 }

        const marked = await Promise.all([
            store.markRunCard(card, job(runId)),
            store.markRunCard(card, job(runId))
        ])

        expect(marked.sort()).toEqual([false, true])
        expect(await jobsOf(runId)).toHaveLength(1)
    })

    it('marks nothing of another organization’s run', async () => {
        const runId = await run()

        expect(await store.markRunCard({ orgId: ids.next(), runId, version: 1 }, job(runId))).toBe(false)

        expect(await jobsOf(runId)).toEqual([])
        expect(await due()).toHaveLength(1)
    })
})
