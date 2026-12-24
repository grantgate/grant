// SPDX-License-Identifier: Apache-2.0
// The runs the reconciler looks at (.plan/09 §9): the same scenarios on SQLite, D1 and Postgres.

import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import { type DueRun, type NewRun, type RunStore, runJobKey, type Store, type Transition } from './store.ts'

const orgId = ids.next()
const at = (ms: number) => new Date(clock.now().getTime() + ms)
const past = at(-1)
const later = at(60_000)

describe.each(harnesses)('due runs on %s', (dialect, make) => {
    let harness: Harness
    let store: RunStore
    /** Sorts before every run of the scenario, and after those of the scenarios before it. */
    let marker: string

    beforeAll(async () => {
        harness = make()
        store = await harness.open()
    })
    afterAll(async () => {
        await store.close()
        await harness.dispose()
    })
    beforeEach(() => {
        marker = ids.next()
    })

    async function queued(more: Partial<NewRun> = {}) {
        const id = ids.next()
        const created = await store.createRun({
            id,
            orgId,
            projectId: ids.next(),
            actionId: 'ship',
            releaseId: ids.next(),
            environmentId: 'staging',
            status: 'queued',
            actorId: 'alice',
            source: 'web',
            lockKey: null,
            envKey: null,
            envExclusive: false,
            now: clock.now(),
            ...more
        })
        expect(created).toMatchObject({ created: true })
        return id
    }

    const move = async (id: string, patch: Transition['patch'], to: Transition['to'] = 'queued') =>
        expect(await store.transition({ id, from: ['queued'], to, now: clock.now(), patch })).toBe(true)

    const running = async (patch: Transition['patch']) => {
        const id = await queued()
        await move(id, patch, 'running')
        return id
    }
    const uncertain = async (patch: Transition['patch']) => {
        const id = await queued()
        await move(id, { dispatchUncertain: true, ...patch })
        return id
    }

    const enqueue = (runId: string, job: 'dispatch' | 'reconcile') =>
        store.enqueue({
            id: ids.next(),
            orgId,
            type: `run.${job}`,
            payload: { runId },
            runAt: clock.now(),
            dedupeKey: runJobKey(runId, job)
        })

    const due = async (query: { after?: string; limit?: number } = {}) =>
        store.listDueRuns({ now: clock.now(), after: marker, limit: 100, ...query })
    const found = async () => (await due()).map(({ runId, needs }) => [runId, needs])

    it('lists running and uncertain runs whose look is due, or whose time is up', async () => {
        const overdue = await running({ nextReconcileAt: past, timeoutAt: later })
        const lost = await uncertain({ nextReconcileAt: clock.now() })
        const unset = await running({ timeoutAt: later })
        const expired = await running({ nextReconcileAt: later, timeoutAt: past })
        await running({ nextReconcileAt: later, timeoutAt: later })
        await uncertain({ nextReconcileAt: later })

        expect(await found()).toEqual([overdue, lost, unset, expired].map((id) => [id, 'reconcile']))
    })

    it('leaves finished runs and runs that wait for a person', async () => {
        for (const status of ['succeeded', 'failed', 'cancelled', 'dispatch_failed', 'timed_out'] as const) {
            const id = await queued()
            await move(id, { nextReconcileAt: past, timeoutAt: past }, status)
        }
        await queued({ status: 'awaiting_approval' })

        expect(await due()).toEqual([])
    })

    it('lists a queued run that lost its dispatch job, and none that still has one', async () => {
        const without = await queued()
        const waiting = await queued()
        await enqueue(waiting, 'dispatch')
        // A job of the other kind stands in for neither.
        const other = await queued()
        await enqueue(other, 'reconcile')

        expect(await due()).toEqual<DueRun[]>([
            { runId: without, orgId, needs: 'dispatch', dispatchAt: null },
            { runId: other, orgId, needs: 'dispatch', dispatchAt: null }
        ])
    })

    it('counts a dispatch job as open while it is claimed, and not once it is over', async () => {
        const id = await queued()
        await enqueue(id, 'dispatch')
        const claimed = await store.claimJobs('worker', 100, clock.now(), ['run.dispatch'])
        const job = claimed.find((each) => (each.payload as { runId: string }).runId === id)
        if (!job) throw new Error('no job to claim')
        expect((await found()).map(([runId]) => runId)).not.toContain(id)

        const claim = { id: job.id, worker: 'worker', attempts: job.attempts }
        await store.failJob(claim, { code: 'internal', message: 'no', retryable: false }, null, clock.now())

        expect(await found()).toContainEqual([id, 'dispatch'])
    })

    it('leaves a run that has an open reconcile job, whatever else it has', async () => {
        const looked = await running({ nextReconcileAt: past })
        await enqueue(looked, 'reconcile')
        const sent = await running({ nextReconcileAt: past })
        await enqueue(sent, 'dispatch')

        expect(await found()).toEqual([[sent, 'reconcile']])
    })

    it('pages by id, so that runs which stay due hide no later one', async () => {
        const made: string[] = []
        for (let index = 0; index < 5; index++) made.push(await running({ nextReconcileAt: past }))

        const first = await due({ limit: 2 })
        const second = await due({ limit: 2, after: first.at(-1)?.runId as string })
        const third = await due({ limit: 2, after: second.at(-1)?.runId as string })

        expect([...first, ...second, ...third].map(({ runId }) => runId)).toEqual(made)
    })

    it('gives the time a dispatch was to happen', async () => {
        const dispatchAt = at(5_000)
        const id = await queued()
        // Only admission records it, which these runs have none of.
        // biome-ignore lint/suspicious/noExplicitAny: the Drizzle instance differs per dialect.
        const db = (store as Store).authDatabase.db as any
        const set = sql`UPDATE run SET dispatch_at = ${dispatchAt.toISOString()} WHERE id = ${id}`
        await (dialect === 'postgres' ? db.execute(set) : db.run(set))

        expect(await due()).toContainEqual({ runId: id, orgId, needs: 'dispatch', dispatchAt })
    })
})
