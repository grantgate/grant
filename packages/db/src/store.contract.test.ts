// SPDX-License-Identifier: Apache-2.0
// Repository contract (.plan/09 §24): the same scenarios on SQLite, D1 and Postgres.
// Postgres runs when GRANT_TEST_PG_URL points at a server where the user may create databases.
// Time and ids come from a fixed Clock and a sequential IdGenerator, so failures replay exactly.

import { cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type LockSettings, runLocks } from '@grantgate/core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import type { JobRow, NewJob, NewRun, RunStore } from './store.ts'

const org = ids.next()
const runIdOf = (job: JobRow) => (job.payload as { runId?: string }).runId

describe.each(harnesses)('RunStore on %s', (_name, make) => {
    let harness: Harness
    let store: RunStore
    // Each scenario uses its own project and release, so scenarios never share locks or run numbers.
    let project: string
    let release: string

    const press = (lock: LockSettings, overrides: Partial<NewRun> = {}): NewRun => {
        const environmentId = overrides.environmentId === undefined ? 'production' : overrides.environmentId
        const actionId = overrides.actionId ?? 'ota'

        return {
            id: ids.next(),
            orgId: org,
            projectId: project,
            actionId,
            releaseId: release,
            environmentId,
            status: 'queued',
            actorId: 'alice',
            source: 'web',
            now: clock.now(),
            ...runLocks(lock, { projectId: project, actionId, releaseId: release, environmentId }),
            ...overrides
        }
    }

    const job = (runId: string, overrides: Partial<NewJob> = {}): NewJob => ({
        id: ids.next(),
        orgId: org,
        type: 'run.dispatch',
        payload: { runId },
        priority: 10,
        runAt: clock.now(),
        ...overrides
    })

    const jobsOf = async (runId: string) => (await store.listJobs()).filter((item) => runIdOf(item) === runId)
    const ship: LockSettings = { scope: 'release', group: 'ship' }

    beforeAll(async () => {
        harness = make()
        store = await harness.open()
    })

    afterAll(async () => {
        await store.close()
        await harness.dispose()
    })

    const scenario = (title: string, body: () => Promise<void>) =>
        it(title, async () => {
            project = ids.next()
            release = ids.next()
            await body()
        })

    scenario('creates a run and its dispatch job together, numbering runs per project', async () => {
        const first = press({ scope: 'none' })
        const second = press({ scope: 'none' })

        expect(await store.createRun(first, [job(first.id)])).toMatchObject({
            created: true,
            run: { number: 1 }
        })
        expect(await store.createRun(second)).toMatchObject({ created: true, run: { number: 2 } })
        expect(await jobsOf(first.id)).toHaveLength(1)
    })

    scenario(
        'refuses a second run on a held lock, names the holder, and writes no job for the loser',
        async () => {
            const first = press(ship)
            const second = press(ship, { actorId: 'bob', actionId: 'native' })

            await store.createRun(first, [job(first.id)])

            expect(await store.createRun(second, [job(second.id)])).toMatchObject({
                created: false,
                reason: 'locked',
                holder: { id: first.id, actorId: 'alice' }
            })
            expect(await store.getRun(second.id)).toBeUndefined()
            expect(await jobsOf(second.id)).toHaveLength(0)
        }
    )

    scenario('lets exactly one of many simultaneous presses win', async () => {
        const presses = Array.from({ length: 8 }, (_, index) => press(ship, { actorId: `user-${index}` }))
        const results = await Promise.all(presses.map((run) => store.createRun(run, [job(run.id)])))
        const winners = presses.filter((_, index) => results[index]?.created)

        expect(winners).toHaveLength(1)
        expect(
            (await store.listJobs()).filter((item) => presses.some((run) => run.id === runIdOf(item)))
        ).toHaveLength(1)
        expect(
            results
                .filter((result) => !result.created)
                .every((result) => 'reason' in result && result.reason === 'locked')
        ).toBe(true)
    })

    scenario(
        'gives simultaneous unlocked runs of one project distinct numbers instead of failing',
        async () => {
            const presses = Array.from({ length: 8 }, () => press({ scope: 'none' }))
            const results = await Promise.all(presses.map((run) => store.createRun(run)))
            const numbers = results.map((result) => (result.created ? result.run.number : 0))

            expect(results.every((result) => result.created)).toBe(true)
            expect(new Set(numbers).size).toBe(8)
        }
    )

    scenario('releases the lock when the run finishes or its dispatch fails', async () => {
        const first = press(ship)
        await store.createRun(first)
        await store.transition({ id: first.id, from: ['queued'], to: 'running', now: clock.now() })
        await store.transition({ id: first.id, from: ['running'], to: 'succeeded', now: clock.now() })

        const second = press(ship)
        expect((await store.createRun(second)).created).toBe(true)

        await store.transition({ id: second.id, from: ['queued'], to: 'dispatch_failed', now: clock.now() })
        expect((await store.createRun(press(ship))).created).toBe(true)
    })

    scenario('never locks actions with scope none', async () => {
        expect((await store.createRun(press({ scope: 'none' }))).created).toBe(true)
        expect((await store.createRun(press({ scope: 'none' }))).created).toBe(true)
    })

    scenario(
        'returns the earlier run for a retried idempotency key, even while it holds the lock',
        async () => {
            const first = press(ship, { idempotencyKey: 'request-1' })
            await store.createRun(first)

            expect(await store.createRun(press(ship, { idempotencyKey: 'request-1' }))).toMatchObject({
                created: false,
                reason: 'duplicate',
                existing: { id: first.id }
            })
        }
    )

    scenario('treats a retry with the same run id as a duplicate and writes no second job', async () => {
        const run = press(ship)
        await store.createRun(run, [job(run.id)])

        expect(await store.createRun({ ...run }, [job(run.id)])).toMatchObject({
            created: false,
            reason: 'duplicate',
            existing: { id: run.id }
        })
        expect(await jobsOf(run.id)).toHaveLength(1)
    })

    scenario('lets only one of two racing transitions with the same timestamp win', async () => {
        const run = press({ scope: 'none' })
        await store.createRun(run)

        const at = clock.now()
        const [a, b] = [job(run.id, { type: 'notify.card' }), job(run.id, { type: 'notify.card' })]
        const results = await Promise.all([
            store.transition({ id: run.id, from: ['queued'], to: 'running', now: at }, [a]),
            store.transition({ id: run.id, from: ['queued'], to: 'running', now: at }, [b])
        ])
        const written = (await store.listJobs()).filter((item) => item.id === a.id || item.id === b.id)

        expect(results.filter(Boolean)).toHaveLength(1)
        expect(written).toHaveLength(1)
        expect(written[0]?.id).toBe(results[0] ? a.id : b.id)
    })

    scenario('reports the winner even when a later transition has already moved the run on', async () => {
        const run = press({ scope: 'none' })
        await store.createRun(run)

        const won = await store.transition({ id: run.id, from: ['queued'], to: 'running', now: clock.now() })
        await store.transition({ id: run.id, from: ['running'], to: 'succeeded', now: clock.now() })

        expect(won).toBe(true)
    })

    scenario('rolls the run back when one of its jobs cannot be written', async () => {
        const run = press(ship)
        const broken = job(run.id, { type: null as unknown as string })

        await expect(store.createRun(run, [job(run.id), broken])).rejects.toThrow()
        expect(await store.getRun(run.id)).toBeUndefined()
        expect(await jobsOf(run.id)).toHaveLength(0)
    })

    scenario('fails loudly instead of dropping a dispatch job that hits an open dedupe key', async () => {
        await store.enqueue(job(ids.next(), { dedupeKey: `dispatch:${project}` }))

        const run = press({ scope: 'none' })
        await expect(
            store.createRun(run, [job(run.id, { dedupeKey: `dispatch:${project}` })])
        ).rejects.toThrow()
        expect(await store.getRun(run.id)).toBeUndefined()
    })

    scenario('skips only jobs that ask for it, and still writes the rest of the group', async () => {
        await store.enqueue(job(ids.next(), { type: 'notify.card', dedupeKey: `card:${project}` }))

        const run = press({ scope: 'none' })
        const card = job(run.id, { type: 'notify.card', dedupeKey: `card:${project}`, onDuplicate: 'skip' })
        const dispatch = job(run.id)

        expect((await store.createRun(run, [card, dispatch])).created).toBe(true)
        expect((await jobsOf(run.id)).map((item) => item.id)).toEqual([dispatch.id])
    })

    scenario('keeps an environment exclusive while a scope-environment run is active', async () => {
        const migrate = press({ scope: 'environment' }, { actionId: 'migrate' })
        await store.createRun(migrate)

        expect(await store.createRun(press({ scope: 'release_environment' }))).toMatchObject({
            created: false,
            reason: 'locked',
            holder: { id: migrate.id }
        })
        expect(
            (await store.createRun(press({ scope: 'release_environment' }, { environmentId: 'staging' })))
                .created
        ).toBe(true)
        expect((await store.createRun(press({ scope: 'none' }))).created).toBe(true)
    })

    scenario('refuses an environment-wide run while other runs use that environment', async () => {
        const ota = press({ scope: 'release_environment' })
        await store.createRun(ota)

        expect(await store.createRun(press({ scope: 'environment' }, { actionId: 'migrate' }))).toMatchObject(
            {
                created: false,
                reason: 'locked',
                holder: { id: ota.id }
            }
        )
    })

    scenario('dedupes open jobs by key', async () => {
        const dedupeKey = `notify:${project}`

        expect(await store.enqueue(job(ids.next(), { type: 'notify.card', dedupeKey }))).toBe(true)
        expect(await store.enqueue(job(ids.next(), { type: 'notify.card', dedupeKey }))).toBe(false)
    })

    scenario('never hands the same job to two workers', async () => {
        const mine = Array.from({ length: 6 }, () => job(ids.next(), { type: `reconcile:${project}` }))

        for (const item of mine) {
            await store.enqueue(item)
        }

        clock.advance(1000)
        const [first, second] = await Promise.all([
            store.claimJobs('w1', 100, clock.now()),
            store.claimJobs('w2', 100, clock.now())
        ])
        const claimed = [...first, ...second].map((item) => item.id)

        expect(new Set(claimed).size).toBe(claimed.length)
        expect(mine.every((item) => claimed.includes(item.id))).toBe(true)
    })

    scenario('marks a job dead once it has used up its attempts', async () => {
        const fragile = job(ids.next(), { type: `fragile:${project}`, maxAttempts: 2 })
        await store.enqueue(fragile)

        clock.advance(1000)
        expect((await store.claimJobs('w1', 100, clock.now())).some((item) => item.id === fragile.id)).toBe(
            true
        )
        clock.advance(61_000) // the worker died; its lock expired
        expect((await store.claimJobs('w2', 100, clock.now())).some((item) => item.id === fragile.id)).toBe(
            true
        )
        clock.advance(61_000)
        expect((await store.claimJobs('w3', 100, clock.now())).some((item) => item.id === fragile.id)).toBe(
            false
        )
        expect((await store.listJobs()).find((item) => item.id === fragile.id)).toMatchObject({
            status: 'dead',
            attempts: 2
        })
    })

    it('treats run ids that are not UUIDs as not found', async () => {
        expect(await store.getRun('abc')).toBeUndefined()
        expect(await store.getRunDetail('abc')).toBeUndefined()
        expect(await store.transition({ id: 'abc', from: ['queued'], to: 'running', now: clock.now() })).toBe(
            false
        )
        expect(await store.appendRunEvent('abc', { type: 'note', actor: 'system' }, clock.now())).toBe(false)
        expect(await store.listRunEvents('abc')).toEqual([])
    })

    scenario('stores the dispatch and result columns a transition sets, and its run events', async () => {
        const created = press({ scope: 'none' })
        const at = (seconds: number) => new Date(clock.now().getTime() + seconds * 1000)
        const hash = 'ab'.repeat(32)

        await store.createRun(created)
        expect(await store.getRunDetail(created.id)).toMatchObject({
            id: created.id,
            orgId: org,
            status: 'queued',
            externalRef: null,
            executorState: null,
            dispatchUncertain: false,
            callbackTokenHash: null,
            result: null,
            startedAt: null
        })

        expect(
            await store.transition({
                id: created.id,
                from: ['queued'],
                to: 'running',
                now: at(1),
                patch: {
                    externalRef: {
                        id: '9001',
                        url: 'https://ci/9001',
                        data: { repo: 'acme/app', attempt: 1 }
                    },
                    executorState: { repo: 'acme/app', nested: { ok: true } },
                    dispatchUncertain: true,
                    callbackTokenHash: hash,
                    callbackTokenExpiresAt: at(7200),
                    startedAt: at(1),
                    timeoutAt: at(3600),
                    nextReconcileAt: at(31)
                },
                events: [
                    { type: 'dispatch_result', actor: 'system', payload: { ok: true } },
                    { type: 'status_changed', fromStatus: 'queued', toStatus: 'running', actor: 'system' }
                ]
            })
        ).toBe(true)

        expect(await store.getRunDetail(created.id)).toMatchObject({
            status: 'running',
            version: 2,
            externalRef: { id: '9001', url: 'https://ci/9001', data: { repo: 'acme/app', attempt: 1 } },
            executorState: { repo: 'acme/app', nested: { ok: true } },
            dispatchUncertain: true,
            callbackTokenHash: hash,
            callbackTokenExpiresAt: at(7200),
            startedAt: at(1),
            timeoutAt: at(3600),
            nextReconcileAt: at(31),
            finishedAt: null,
            updatedAt: at(1)
        })

        // Undefined leaves a column alone; null clears it.
        await store.transition({
            id: created.id,
            from: ['running'],
            to: 'succeeded',
            now: at(2),
            patch: {
                dispatchUncertain: false,
                nextReconcileAt: null,
                finishedAt: at(2),
                result: { conclusion: 'succeeded', links: [{ label: 'Logs', url: 'https://ci/9001' }] }
            }
        })
        expect(await store.getRunDetail(created.id)).toMatchObject({
            status: 'succeeded',
            dispatchUncertain: false,
            nextReconcileAt: null,
            startedAt: at(1),
            callbackTokenHash: hash,
            result: { conclusion: 'succeeded', links: [{ label: 'Logs', url: 'https://ci/9001' }] }
        })

        expect(
            (await store.listRunEvents(created.id)).map(
                ({ type, fromStatus, toStatus, payload, actor, createdAt }) => ({
                    type,
                    fromStatus,
                    toStatus,
                    payload,
                    actor,
                    createdAt
                })
            )
        ).toEqual([
            {
                type: 'dispatch_result',
                fromStatus: null,
                toStatus: null,
                payload: { ok: true },
                actor: 'system',
                createdAt: at(1)
            },
            {
                type: 'status_changed',
                fromStatus: 'queued',
                toStatus: 'running',
                payload: {},
                actor: 'system',
                createdAt: at(1)
            }
        ])
    })

    scenario('writes neither patch nor events for a transition that lost', async () => {
        const created = press({ scope: 'none' })

        await store.createRun(created)
        expect(
            await store.transition({
                id: created.id,
                from: ['running'],
                to: 'succeeded',
                now: clock.now(),
                patch: { finishedAt: clock.now(), callbackTokenHash: 'cd'.repeat(32) },
                events: [{ type: 'status_changed', actor: 'run_token' }]
            })
        ).toBe(false)
        expect(await store.getRunDetail(created.id)).toMatchObject({
            status: 'queued',
            finishedAt: null,
            callbackTokenHash: null,
            version: 1
        })
        expect(await store.listRunEvents(created.id)).toEqual([])
    })

    scenario('lets only the caller that read the current version claim the run', async () => {
        const created = press({ scope: 'none' })

        await store.createRun(created)
        const read = (await store.getRunDetail(created.id))?.version as number
        const claim = () =>
            store.transition({
                id: created.id,
                from: ['queued'],
                to: 'queued',
                now: clock.now(),
                expectedVersion: read,
                patch: { dispatchUncertain: true },
                events: [{ type: 'dispatch_attempt', actor: 'system' }]
            })
        const results = await Promise.all([claim(), claim(), claim()])

        expect(results.filter(Boolean)).toHaveLength(1)
        expect(await store.getRunDetail(created.id)).toMatchObject({
            version: read + 1,
            dispatchUncertain: true
        })
        expect(await store.listRunEvents(created.id)).toHaveLength(1)
        // A stale version loses even when the status still matches.
        expect(await claim()).toBe(false)
    })

    scenario('records one result when several finishes race', async () => {
        const created = press({ scope: 'none' })

        await store.createRun(created)
        await store.transition({ id: created.id, from: ['queued'], to: 'running', now: clock.now() })

        const outcomes = ['succeeded', 'failed', 'cancelled', 'succeeded', 'failed'] as const
        const results = await Promise.all(
            outcomes.map((to) =>
                store.transition({
                    id: created.id,
                    from: ['queued', 'running'],
                    to,
                    now: clock.now(),
                    patch: { result: { conclusion: to } },
                    events: [
                        { type: 'status_changed', fromStatus: 'running', toStatus: to, actor: 'run_token' }
                    ]
                })
            )
        )
        const detail = await store.getRunDetail(created.id)
        const events = await store.listRunEvents(created.id)

        expect(results.filter(Boolean)).toHaveLength(1)
        expect(events).toHaveLength(1)
        expect(events[0]?.toStatus).toBe(detail?.status)
        expect(detail?.result).toEqual({ conclusion: detail?.status })
    })

    scenario('appends run events to an existing run only', async () => {
        const created = press({ scope: 'none' })

        await store.createRun(created)
        expect(
            await store.appendRunEvent(
                created.id,
                { type: 'callback_event', actor: 'run_token', payload: { note: 'Building' } },
                clock.now()
            )
        ).toBe(true)
        expect(await store.appendRunEvent(ids.next(), { type: 'note', actor: 'system' }, clock.now())).toBe(
            false
        )
        expect((await store.listRunEvents(created.id)).map((event) => event.payload)).toEqual([
            { note: 'Building' }
        ])
    })
})

describe('openSqlite', () => {
    it('finds its migrations when installed under a path with spaces and Thai letters', async () => {
        const root = mkdtempSync(join(tmpdir(), 'grant path ไทย '))
        const here = fileURLToPath(new URL('..', import.meta.url).href)

        try {
            cpSync(join(here, 'src'), join(root, 'src'), { recursive: true })
            cpSync(join(here, 'migrations'), join(root, 'migrations'), { recursive: true })
            symlinkSync(join(here, 'node_modules'), join(root, 'node_modules'))

            const moved = (await import(join(root, 'src', 'open.ts'))) as typeof import('./open.ts')
            const store = moved.openSqlite(join(root, 'grant.db'))

            await store.close()
        } finally {
            rmSync(root, { recursive: true, force: true })
        }
    })
})
