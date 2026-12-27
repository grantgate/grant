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
import { type JobRow, LAPSED_JOB, type NewJob, type NewRun, type RunStore, type Transition } from './store.ts'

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

    // The queue is tested with types of its own too.
    const job = (
        runId: string,
        { type = 'run.dispatch', ...overrides }: Partial<Omit<NewJob, 'type'>> & { type?: string } = {}
    ): NewJob => ({
        id: ids.next(),
        orgId: org,
        type: type as NewJob['type'],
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

    scenario('guards the transition, events and jobs with the database clock and version', async () => {
        const run = press({ scope: 'none' })
        expect(await store.createRun(run)).toMatchObject({ created: true })
        const next: Transition = {
            id: run.id,
            from: ['queued'],
            to: 'running',
            now: clock.now(),
            expectedVersion: 1,
            events: [{ type: 'status_changed', fromStatus: 'queued', toStatus: 'running', actor: 'system' }]
        }
        const pending = job(run.id, { type: 'notify.card' })
        for (const timeWindow of [
            { from: -1, until: 0 },
            { from: Number.MAX_SAFE_INTEGER - 1, until: Number.MAX_SAFE_INTEGER }
        ]) {
            expect(await store.transition({ ...next, timeWindow }, [pending])).toBe(false)
        }
        await expect(
            store.transition({ ...next, timeWindow: { from: 0, until: 0 } }, [pending])
        ).rejects.toThrow('Run transition time window must be integer epoch milliseconds')
        // A caller timestamp inside an otherwise expired window must not authorize the write.
        expect(
            await store.transition({ ...next, now: new Date(-1), timeWindow: { from: -1, until: 0 } }, [
                pending
            ])
        ).toBe(false)
        const timeWindow = { from: Number.MIN_SAFE_INTEGER, until: Number.MAX_SAFE_INTEGER }
        expect(await store.transition({ ...next, expectedVersion: 2, timeWindow }, [pending])).toBe(false)
        expect(await store.getRun(run.id)).toMatchObject({ status: 'queued', version: 1 })
        expect(await store.listRunEvents(run.id)).toEqual([])
        expect(await jobsOf(run.id)).toEqual([])
        expect(await store.transition({ ...next, timeWindow }, [pending])).toBe(true)
        expect(await store.getRun(run.id)).toMatchObject({ status: 'running', version: 2 })
        expect(await store.listRunEvents(run.id)).toMatchObject([{ toStatus: 'running' }])
        expect(await jobsOf(run.id)).toHaveLength(1)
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

    scenario('claims by priority and then by how long due, lapsed jobs among the waiting', async () => {
        const [one, two] = [`one:${project}`, `two:${project}`]
        const made = (type: string, priority: number, runAt = clock.now()) =>
            job(ids.next(), { type, priority, runAt })
        const lapsed = made(one, 0)
        await store.enqueue(lapsed)
        clock.advance(1000)
        await store.claimJobs('gone', 1, clock.now(), [one])
        clock.advance(61_000)
        const urgent = made(two, 10)
        const waited = made(one, 0)
        const low = made(two, -1, lapsed.runAt)
        const later = made(one, 10, new Date(clock.now().getTime() + 5000))
        for (const item of [urgent, waited, low, later]) await store.enqueue(item)
        const claim = async (limit: number) =>
            (await store.claimJobs('w1', limit, clock.now(), [one, two])).map((item) => item.id).toSorted()

        expect(await claim(2)).toEqual([urgent.id, lapsed.id].toSorted())
        expect(await claim(1)).toEqual([waited.id])
        expect(await claim(10)).toEqual([low.id])
        clock.advance(5000)
        expect(await claim(10)).toEqual([later.id])
    })

    scenario('gives each job to one claimer where many claim at once, a few each', async () => {
        const types = [`a:${project}`, `b:${project}`, `c:${project}`]
        const mine = Array.from({ length: 48 }, (_, n) =>
            job(ids.next(), { type: types[n % 3] as string, priority: (n % 2) * 10 })
        )
        for (const item of mine) await store.enqueue(item)
        clock.advance(1000)
        const claimed: string[] = []
        const claimer = async (worker: string) => {
            for (;;) {
                const jobs = await store.claimJobs(worker, 3, clock.now(), types)
                if (jobs.length === 0) return
                expect(jobs.length).toBeLessThanOrEqual(3)
                claimed.push(...jobs.map((item) => item.id))
            }
        }

        await Promise.all(['w1', 'w2', 'w3', 'w4', 'w5', 'w6'].map(claimer))
        // One may find nothing while others hold what is left for that moment.
        await claimer('last')

        expect(claimed.toSorted()).toEqual(mine.map((item) => item.id).toSorted())
    })

    scenario('ends and hands over a waiting job that has no attempt left, due or not', async () => {
        const type = `spent:${project}`
        const spent = job(ids.next(), { type, maxAttempts: 0, runAt: new Date(clock.now().getTime() + 5000) })
        const ended: JobRow[] = []
        await store.enqueue(spent)

        expect(await store.claimJobs('w1', 10, clock.now(), [type], (dead) => ended.push(...dead))).toEqual(
            []
        )

        expect(ended).toMatchObject([{ id: spent.id, status: 'dead', attempts: 0, lastError: null }])
    })

    const claimOne = async (worker: string, type: string) => {
        const claimed = await store.claimJobs(worker, 100, clock.now(), [type])

        expect(claimed).toHaveLength(1)
        return claimed[0] as JobRow
    }
    const rowOf = async (id: string) => (await store.listJobs()).find((item) => item.id === id)

    scenario('adds a job only once by its id, while it is open and after', async () => {
        const type = `once:${project}`
        // Its dedupe key is there with it: skipped for the id, not refused for the key.
        const item = job(ids.next(), { type, onDuplicate: 'once', dedupeKey: `once:${project}` })

        expect(await store.enqueue(item)).toBe(true)
        expect(await store.enqueue(item)).toBe(false)

        clock.advance(1000)
        const mine = await claimOne('w1', type)
        expect(
            await store.completeJob({ id: mine.id, worker: 'w1', attempts: mine.attempts }, clock.now())
        ).toBe(true)

        expect(await store.enqueue(item)).toBe(false)
        expect((await rowOf(item.id))?.status).toBe('succeeded')
    })

    scenario('says whether an open job has a dedupe key that starts so', async () => {
        const type = `open:${project}`
        const prefix = `open:${project}:`
        const item = job(ids.next(), { type, dedupeKey: `${prefix}one` })
        const open = (orgId = org, start = prefix) => store.hasOpenJob({ orgId }, start)

        expect(await open()).toBe(false)
        await store.enqueue(item)
        expect(await open()).toBe(true)
        expect(await open(ids.next())).toBe(false)
        expect(await open(org, `open:${project}x`)).toBe(false)

        clock.advance(1000)
        const mine = await claimOne('w1', type)
        expect(await open()).toBe(true)
        await store.completeJob({ id: mine.id, worker: 'w1', attempts: mine.attempts }, clock.now())
        expect(await open()).toBe(false)
    })

    scenario('amends a job only while it runs that attempt', async () => {
        const type = `amend:${project}`
        const item = job(ids.next(), { type })
        const amend = (attempts: number) => store.amendJob(item.id, attempts, { note: attempts }, clock.now())
        await store.enqueue(item)

        expect(await amend(0)).toBe(false)
        clock.advance(1000)
        const mine = await claimOne('w1', type)
        expect(await amend(mine.attempts + 1)).toBe(false)
        expect(await amend(mine.attempts)).toBe(true)
        expect((await rowOf(item.id))?.payload).toEqual({ note: 1 })
    })

    scenario('claims only the types asked for, and says whose job it is', async () => {
        const type = `health:${project}`
        const other = `other:${project}`
        const mine = job(ids.next(), { type, maxAttempts: 3 })
        await store.enqueue(mine)
        await store.enqueue(job(ids.next(), { type: other }))

        clock.advance(1000)
        expect(await store.claimJobs('w1', 100, clock.now(), [])).toEqual([])
        expect(await claimOne('w1', type)).toMatchObject({
            id: mine.id,
            orgId: org,
            type,
            status: 'running',
            attempts: 1,
            maxAttempts: 3,
            runAt: mine.runAt,
            createdAt: mine.runAt,
            lastError: null
        })
        expect((await store.listJobs()).filter((item) => item.type === other)).toMatchObject([
            { status: 'pending', attempts: 0 }
        ])
    })

    scenario('completes a job only for the claim that holds it', async () => {
        const type = `complete:${project}`
        const mine = job(ids.next(), { type })
        await store.enqueue(mine)

        clock.advance(1000)
        const claimed = await claimOne('w1', type)

        expect(await store.completeJob({ id: mine.id, worker: 'w2', attempts: 1 }, clock.now())).toBe(false)
        expect(await store.completeJob({ id: mine.id, worker: 'w1', attempts: 2 }, clock.now())).toBe(false)
        expect(await store.completeJob({ id: ids.next(), worker: 'w1', attempts: 1 }, clock.now())).toBe(
            false
        )
        expect(await store.completeJob({ id: 'not-a-uuid', worker: 'w1', attempts: 1 }, clock.now())).toBe(
            false
        )
        expect(
            await store.completeJob({ id: mine.id, worker: 'w1', attempts: claimed.attempts }, clock.now())
        ).toBe(true)
        expect(await rowOf(mine.id)).toMatchObject({ status: 'succeeded' })
        expect(await store.completeJob({ id: mine.id, worker: 'w1', attempts: 1 }, clock.now())).toBe(false)
        // Done: a dedupe key is free again.
        expect(await store.enqueue(job(ids.next(), { type, dedupeKey: `k:${project}` }))).toBe(true)
    })

    scenario('does not let a worker whose lock lapsed finish the job claimed again', async () => {
        const type = `lapsed:${project}`
        const mine = job(ids.next(), { type })
        await store.enqueue(mine)

        clock.advance(1000)
        await claimOne('w1', type)
        clock.advance(61_000)
        await claimOne('w2', type)

        expect(await store.completeJob({ id: mine.id, worker: 'w1', attempts: 1 }, clock.now())).toBe(false)
        expect(
            await store.failJob(
                { id: mine.id, worker: 'w1', attempts: 1 },
                { code: 'x', message: 'late', retryable: true },
                null,
                clock.now()
            )
        ).toBe(false)
        expect(await rowOf(mine.id)).toMatchObject({ status: 'running', attempts: 2, lastError: null })
        expect(await store.completeJob({ id: mine.id, worker: 'w2', attempts: 2 }, clock.now())).toBe(true)
    })

    scenario('retries a failed job at the time given, and keeps why it failed', async () => {
        const type = `retry:${project}`
        const mine = job(ids.next(), { type, maxAttempts: 2, dedupeKey: `retry:${project}` })
        const failure = { code: 'unavailable', message: 'GitHub answered 503', retryable: true }
        await store.enqueue(mine)

        clock.advance(1000)
        await claimOne('w1', type)
        const retryAt = new Date(clock.now().getTime() + 5000)

        expect(
            await store.failJob({ id: mine.id, worker: 'w1', attempts: 1 }, failure, retryAt, clock.now())
        ).toBe(true)
        expect(await rowOf(mine.id)).toMatchObject({
            status: 'pending',
            attempts: 1,
            runAt: retryAt,
            lastError: failure
        })
        // Still open while it waits: the dedupe key stays taken.
        expect(await store.enqueue(job(ids.next(), { type, dedupeKey: `retry:${project}` }))).toBe(false)
        clock.advance(4000)
        expect(await store.claimJobs('w1', 100, clock.now(), [type])).toEqual([])
        clock.advance(1000)
        await claimOne('w2', type)

        // Its last attempt: a retry asked for is not given, and the job is dead.
        expect(
            await store.failJob(
                { id: mine.id, worker: 'w2', attempts: 2 },
                failure,
                new Date(clock.now().getTime() + 5000),
                clock.now()
            )
        ).toBe(true)
        expect(await rowOf(mine.id)).toMatchObject({ status: 'dead', attempts: 2, lastError: failure })
        expect(await store.enqueue(job(ids.next(), { type, dedupeKey: `retry:${project}` }))).toBe(true)
    })

    scenario('puts a job back until later without counting the attempt', async () => {
        const type = `defer:${project}`
        const mine = job(ids.next(), { type, maxAttempts: 1, dedupeKey: `defer:${project}` })
        await store.enqueue(mine)

        clock.advance(1000)
        await claimOne('w1', type)
        const later = new Date(clock.now().getTime() + 5000)

        expect(await store.deferJob({ id: mine.id, worker: 'w2', attempts: 1 }, later, clock.now())).toBe(
            false
        )
        expect(await store.deferJob({ id: mine.id, worker: 'w1', attempts: 1 }, later, clock.now())).toBe(
            true
        )
        expect(await rowOf(mine.id)).toMatchObject({
            status: 'pending',
            attempts: 0,
            runAt: later,
            lastError: null
        })
        // Still open, and not out of attempts: claimed again once it is time.
        expect(await store.enqueue(job(ids.next(), { type, dedupeKey: `defer:${project}` }))).toBe(false)
        expect(await store.claimJobs('w1', 100, clock.now(), [type])).toEqual([])
        clock.advance(5000)
        expect(await claimOne('w1', type)).toMatchObject({ id: mine.id, attempts: 1 })
    })

    scenario('marks a job dead when it fails without a retry', async () => {
        const type = `final:${project}`
        const mine = job(ids.next(), { type })
        const failure = { code: 'invalid_config', message: 'no such connection', retryable: false }
        await store.enqueue(mine)

        clock.advance(1000)
        await claimOne('w1', type)

        expect(
            await store.failJob({ id: mine.id, worker: 'w1', attempts: 1 }, failure, null, clock.now())
        ).toBe(true)
        expect(await rowOf(mine.id)).toMatchObject({ status: 'dead', attempts: 1, lastError: failure })
        clock.advance(60_000)
        expect(await store.claimJobs('w1', 100, clock.now(), [type])).toEqual([])
    })

    scenario('prunes finished jobs past their retention, and nothing open', async () => {
        const type = `prune:${project}`
        const done = job(ids.next(), { type })
        const dead = job(ids.next(), { type })
        const open = job(ids.next(), { type })

        for (const item of [done, dead, open]) {
            await store.enqueue(item)
        }

        clock.advance(1000)
        const claims = await store.claimJobs('w1', 100, clock.now(), [type])
        const attemptOf = (id: string) => claims.find((item) => item.id === id)?.attempts as number

        await store.completeJob({ id: done.id, worker: 'w1', attempts: attemptOf(done.id) }, clock.now())
        await store.failJob(
            { id: dead.id, worker: 'w1', attempts: attemptOf(dead.id) },
            { code: 'x', message: 'gone', retryable: false },
            null,
            clock.now()
        )
        const finished = clock.now()

        await store.pruneJobs({ succeeded: finished, dead: finished })
        expect(await rowOf(done.id)).toMatchObject({ status: 'succeeded' })
        expect(await rowOf(dead.id)).toMatchObject({ status: 'dead' })
        clock.advance(1000)
        const later = clock.now()

        expect(await store.pruneJobs({ succeeded: later, dead: finished })).toBeGreaterThanOrEqual(1)
        expect(await rowOf(done.id)).toBeUndefined()
        expect(await rowOf(dead.id)).toMatchObject({ status: 'dead' })
        expect(await store.pruneJobs({ succeeded: later, dead: later })).toBeGreaterThanOrEqual(1)
        expect(await rowOf(dead.id)).toBeUndefined()
        expect(await rowOf(open.id)).toMatchObject({ status: 'running' })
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

    scenario(
        'says why a job whose last attempt never came back is dead, and hands it over once',
        async () => {
            const type = `lapsed:${project}`
            const fragile = job(ids.next(), { type, maxAttempts: 1 })
            const ended: JobRow[] = []
            const claim = (worker: string) =>
                store.claimJobs(worker, 100, clock.now(), [type], (dead) => ended.push(...dead))
            const dead = { status: 'dead', attempts: 1, lastError: LAPSED_JOB }
            await store.enqueue(fragile)
            clock.advance(1000)

            expect(await claim('w1')).toHaveLength(1)
            expect(ended).toEqual([])
            clock.advance(61_000) // the worker died; its lock expired
            expect(await claim('w2')).toEqual([])

            expect(ended).toMatchObject([{ id: fragile.id, type, ...dead }])
            expect(await rowOf(fragile.id)).toMatchObject(dead)
            await claim('w3')
            expect(ended).toHaveLength(1)
        }
    )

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
