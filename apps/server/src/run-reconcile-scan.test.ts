// SPDX-License-Identifier: Apache-2.0
// The reconciler's scan on a real SQLite store: what it puts on the queue, and that a job it gives back
// cannot send a run a second time.

import { createRunTokens } from '@grantgate/auth'
import { dispatchRun } from '@grantgate/core'
import { runJobKey } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    answer,
    exec,
    ids,
    orgId,
    publish,
    rows,
    setUp,
    start,
    store,
    tearDown
} from './run-decision.fixtures.ts'
import { RECONCILE_BATCH, runReconcileScan } from './run-reconcile-scan.ts'

beforeEach(setUp)
afterEach(tearDown)

const HOUR = 3_600_000
const at = (ms: number) => new Date(Date.now() + ms)

const scan = (batch?: number) => runReconcileScan({ store, ids, ...(batch && { batch }) })
const jobs = async () =>
    (await store.listJobs()).map(({ type, dedupeKey, status }) => [type, dedupeKey, status])

async function queued() {
    const id = ids.next()
    const created = await store.createRun({
        id,
        orgId,
        projectId: ids.next(),
        actionId: 'ship',
        releaseId: ids.next(),
        environmentId: 'staging',
        lockKey: null,
        envKey: null,
        envExclusive: false,
        status: 'queued',
        actorId: 'user:alice',
        source: 'web',
        now: new Date()
    })
    expect(created).toMatchObject({ created: true })
    return id
}

async function running(nextReconcileAt = at(-HOUR)) {
    const id = await queued()
    const moved = await store.transition({
        id,
        from: ['queued'],
        to: 'running',
        now: new Date(),
        patch: { nextReconcileAt, timeoutAt: at(2 * HOUR) }
    })
    expect(moved).toBe(true)
    return id
}

const dispatchAfter = (ms: number) => {
    const dispatchAt = at(ms)
    exec('UPDATE run SET dispatch_at = ?', dispatchAt.toISOString())
    return dispatchAt
}

describe('a run that is due', () => {
    it('gets one reconcile job, however often it is found', async () => {
        const runId = await running()
        const task = scan()

        await task.run(new Date())
        await task.run(new Date())

        expect(await store.listJobs()).toMatchObject([
            {
                type: 'run.reconcile',
                orgId,
                payload: { runId },
                dedupeKey: runJobKey(runId, 'reconcile'),
                status: 'pending',
                maxAttempts: 5
            }
        ])
    })

    it('is due by the database’s clock, not by the server’s', async () => {
        await running(at(HOUR))

        await scan().run(at(24 * HOUR))

        expect(await jobs()).toEqual([])
    })
})

describe('a run the API queued', () => {
    it('is left to its job, under the key admission gives it', async () => {
        await publish({ action: { guards: {} } })
        const started = await answer(start())
        expect(started).toMatchObject({ http: 201, run: { status: 'queued' } })

        await scan().run(new Date())

        expect(await jobs()).toEqual([
            ['run.dispatch', runJobKey(started.run?.id as string, 'dispatch'), 'pending']
        ])
    })
})

describe('a queued run without a dispatch job', () => {
    it('is given one again, however its last one ended', async () => {
        const runId = await queued()
        const key = runJobKey(runId, 'dispatch')
        const task = scan()

        await task.run(new Date())
        await task.run(new Date())
        expect(await jobs()).toEqual([['run.dispatch', key, 'pending']])

        exec("UPDATE job SET status = 'dead'")
        await task.run(new Date())

        expect((await jobs()).sort()).toEqual([
            ['run.dispatch', key, 'dead'],
            ['run.dispatch', key, 'pending']
        ])
    })

    it('is not sent before its undo window ends, nor put off after it has', async () => {
        await queued()
        const dispatchAt = dispatchAfter(HOUR)
        const now = new Date()

        await scan().run(now)
        const [first] = await store.listJobs()
        exec('DELETE FROM job')
        dispatchAfter(-HOUR)
        await scan().run(now)

        expect(first).toMatchObject({ runAt: dispatchAt })
        expect(await store.listJobs()).toMatchObject([{ runAt: now }])
        expect(rows('SELECT priority FROM job')).toEqual([{ priority: 10 }])
    })

    it('cannot be sent twice by the job it is given while its first one is still sending', async () => {
        const runId = await queued()
        let finish: () => void = () => undefined
        const target = {
            dispatch: vi.fn(
                () =>
                    new Promise<{ externalRef: { id: string } }>((resolve) => {
                        finish = () => resolve({ externalRef: { id: '9001' } })
                    })
            )
        }
        const send = () =>
            dispatchRun(
                { runs: store, tokens: createRunTokens(), clock: { now: () => store.databaseTime() } },
                { runId, target, attempt: 1 }
            )
        // The job is lost, and the scan gives the run another before the first delivery claims it.
        await scan().run(new Date())
        const first = send()
        await vi.waitFor(() => expect(target.dispatch).toHaveBeenCalled())

        expect(await send()).toEqual({ kind: 'skipped', status: 'uncertain' })
        // Claimed, the run is the reconciler's: no more dispatch jobs.
        exec('DELETE FROM job')
        exec("UPDATE run SET next_reconcile_at = '2000-01-01T00:00:00.000Z'")
        await scan().run(new Date())
        expect(await jobs()).toEqual([['run.reconcile', runJobKey(runId, 'reconcile'), 'pending']])

        finish()
        expect(await first).toEqual({ kind: 'running' })
        expect(await send()).toEqual({ kind: 'skipped', status: 'running' })
        expect(target.dispatch).toHaveBeenCalledTimes(1)
    })
})

describe('more due runs than one scan takes', () => {
    /** The runs given a job by one scan, whose jobs then die, so that every run stays due. */
    async function taken(task: ReturnType<typeof scan>) {
        await task.run(new Date())
        const found = (await store.listJobs()).map(({ payload }) => (payload as { runId: string }).runId)
        exec('DELETE FROM job')
        return found
    }

    it('takes 200 at a time', () => {
        expect(RECONCILE_BATCH).toBe(200)
    })

    it('comes to every one of them, though the earlier ones stay due', async () => {
        const made: string[] = []
        for (let index = 0; index < 5; index++) made.push(await running())
        const task = scan(2)

        expect(await taken(task)).toEqual(made.slice(0, 2))
        expect(await taken(task)).toEqual(made.slice(2, 4))
        expect(await taken(task)).toEqual(made.slice(4))
        expect(await taken(task)).toEqual(made.slice(0, 2))
    })

    it('goes past a run that could not be queued the next time', async () => {
        const made: string[] = []
        for (let index = 0; index < 3; index++) made.push(await running())
        let broken = true
        const task = runReconcileScan({
            store: {
                ...store,
                async enqueue(job) {
                    if (broken) throw new Error('no database')
                    return store.enqueue(job)
                }
            },
            ids,
            batch: 2
        })

        await expect(task.run(new Date())).rejects.toThrow('no database')
        broken = false

        expect(await taken(task)).toEqual(made.slice(1))
    })
})
