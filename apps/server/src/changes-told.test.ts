// SPDX-License-Identifier: Apache-2.0
// What the jobs of a server tell that pages read again (09 §10): the handlers and tasks main.ts runs, over a
// real SQLite store wrapped as main.ts wraps it. A server with nothing new to say tells nothing, however busy.

import { type Change, createChangeFeed } from '@grantgate/core'
import { telling } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { approvalExpiry } from './approval-expiry.ts'
import { channelPace } from './card-delivery.ts'
import { healthChecks } from './connection-health.ts'
import { createConnectionTester } from './connection-test.ts'
import { memoryKv } from './connector-runtime.ts'
import { jobHandlers } from './job-handlers.ts'
import { createJobRunner, jobRetention } from './jobs.ts'
import { runCardScan } from './run-card-scan.ts'
import { lookIsDue, publishFor, server, started } from './run-composition.fixtures.ts'
import { composeRuns } from './run-composition.ts'
import { ids, setUp, store, tearDown } from './run-decision.fixtures.ts'
import {
    connect,
    github,
    later,
    log,
    queueClock,
    runtime,
    startProviders
} from './run-dispatch-job.fixtures.ts'
import { RECONCILE_SCAN_MS } from './run-reconcile-scan.ts'
import { createScheduler } from './scheduler.ts'

beforeEach(async () => {
    await setUp()
    await startProviders()
})
afterEach(tearDown)

/** The jobs of a process as main.ts starts them, on a store that tells: what they told, and one round. */
function jobs() {
    const feed = createChangeFeed()
    const heard: Change[] = []
    feed.listen((change) => heard.push(change))
    const watched = telling(store, feed)
    const quiet = { ...log, info: () => {}, debug: () => {} }
    const runs = composeRuns({
        role: 'all',
        store: watched,
        runtime: { ...runtime, kv: memoryKv(runtime.clock) },
        clock: queueClock,
        ids,
        log
    })
    const tester = createConnectionTester({
        store: watched,
        test: async () => ({ status: 'ok', detail: null, checks: [], checkedAt: queueClock.now() })
    })
    const runner = createJobRunner({
        store: watched,
        handlers: jobHandlers({
            runs: runs.handlers,
            cards: {
                store: watched,
                notifierFor: () => undefined,
                pace: channelPace(),
                baseUrl: 'https://grant.acme.test',
                runActions: true,
                clock: queueClock,
                ids,
                log: quiet
            },
            health: { store: watched, tester }
        }),
        worker: 'worker-1',
        concurrency: 4,
        pollMs: 1,
        clock: queueClock,
        log,
        random: () => 0
    })
    const tasks = createScheduler({
        tasks: [
            healthChecks({ store: watched, ids, kinds: ['github'] }),
            jobRetention(watched),
            runCardScan({ store: watched, ids }),
            ...runs.tasks,
            approvalExpiry(watched)
        ],
        clock: queueClock,
        log
    })

    return {
        heard,
        /** The clock moves on, what is due is queued, and every job there is runs to its end. */
        async round(ms: number) {
            later(ms)
            await tasks.tick()
            for (;;) {
                const claimed = await runner.poll()
                await runner.idle()
                if (!claimed) return
            }
        }
    }
}

describe('a server with nothing new to say', () => {
    it('tells nothing in a minute of health checks, card scans, sweeps and pruning', async () => {
        await publishFor('github')
        await connect('github')
        const at = jobs()

        for (let second = 0; second < 60; second++) await at.round(1000)

        const ran = (await store.listJobs()).map(({ type, status }) => `${type} ${status}`)
        expect(ran).toContain('connection.health succeeded')
        expect(at.heard).toEqual([])
    })

    it('tells nothing while a working run is looked at again and again', async () => {
        await publishFor('github')
        const runId = await started(server())
        const at = jobs()
        const look = async () => {
            await lookIsDue()
            await at.round(RECONCILE_SCAN_MS)
        }
        // Sent, then found working: each is news once.
        for (let round = 0; round < 3; round++) await look()
        expect(at.heard).toContainEqual({ kind: 'run', runId })
        expect((await store.getRun(runId))?.status).toBe('running')
        at.heard.length = 0
        const looks = async () =>
            (await store.listJobs()).filter(
                (job) => job.type === 'run.reconcile' && job.status === 'succeeded'
            ).length
        const before = await looks()

        for (let round = 0; round < 20; round++) await look()

        expect(await looks()).toBeGreaterThanOrEqual(before + 20)
        expect(at.heard).toEqual([])

        github.updateRun(github.runs[0]?.id as number, { status: 'completed', conclusion: 'success' })
        await look()
        expect((await store.getRun(runId))?.status).toBe('succeeded')
        expect(at.heard).toContainEqual({ kind: 'run', runId })
    })
})
