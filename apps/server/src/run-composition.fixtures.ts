// SPDX-License-Identifier: Apache-2.0
// For the end-to-end tests of running runs: server processes wired from composeRuns as main.ts would wire
// them, with the API, the job runner and the scheduler, on a real SQLite store. Only the providers, the vault
// and the people who sign in are fakes.

import { runCli } from '@grantgate/cli'
import { expect } from 'vitest'
import { memoryKv } from './connector-runtime.ts'
import { createJobRunner } from './jobs.ts'
import { composeRuns, type RunCompositionOptions } from './run-composition.ts'
import {
    answer,
    appFor,
    clock,
    exec,
    ids,
    post,
    publish,
    releaseId,
    requester,
    rev,
    store
} from './run-decision.fixtures.ts'
import {
    actionFor,
    connect,
    github,
    later,
    log,
    type Provider,
    queueClock,
    runtime
} from './run-dispatch-job.fixtures.ts'
import { RECONCILE_SCAN_MS } from './run-reconcile-scan.ts'
import { createScheduler } from './scheduler.ts'

export const LONG_AGO = '2000-01-01T00:00:00.000Z'

/** One server process. A new one has nothing of an earlier one's but the database. */
export function server(role: RunCompositionOptions['role'] = 'all') {
    const composed = composeRuns({
        role,
        store,
        runtime: { ...runtime, kv: memoryKv(runtime.clock) },
        clock: queueClock,
        ids,
        log
    })
    const runner = createJobRunner({
        store,
        handlers: composed.handlers,
        worker: ids.next(),
        concurrency: 4,
        pollMs: 1,
        clock: queueClock,
        log,
        random: () => 0
    })
    const scheduler = createScheduler({ tasks: composed.tasks, clock: queueClock, log })
    const app = appFor(
        {
            runStart: { store, clock, ids },
            runDecisions: { store, clock, ids, log },
            runWork: { store, clock, log }
        },
        { runs: composed.callbacks }
    )

    /** Every job that is due, and those they queue, to their end: how many ran. */
    async function work() {
        for (let ran = 0; ; ) {
            const claimed = await runner.poll()
            await runner.idle()
            if (!claimed) return ran
            ran += claimed
        }
    }

    return {
        app,
        composed,
        runner,
        work,
        /** The scheduler's next round, a scan's interval on, and what it queued. */
        async scan() {
            later(RECONCILE_SCAN_MS)
            await scheduler.tick()
            return work()
        }
    }
}

export type Server = ReturnType<typeof server>

/** POST /api/v1/runs, as the dashboard sends it. */
export const startRun = ({ app }: Server, more: object = {}) =>
    answer(
        post(
            app,
            requester,
            '',
            { releaseId, releaseRevision: 1, rev, actionId: 'ship', environmentId: 'staging', ...more },
            { 'idempotency-key': ids.next(), 'x-grant-confirm': 'yes' }
        )
    )

export async function started(at: Server, status = 'queued') {
    const response = await startRun(at)
    expect(response).toMatchObject({ http: 201, run: { status } })
    return response.run?.id as string
}

/** Publishes `ship` on a new connection of the provider. It may be run again, so a second start tells of a lock. */
export async function publishFor(provider: Provider, more: object = {}, config: object = {}) {
    const action = actionFor(provider, await connect(provider), { guards: {}, rerun: 'always', ...more })

    Object.assign(action.executor.config, config)
    await publish({ action })
}

/** `grant run …` in the GitHub workflow that was started, with the context it was given. */
export async function workflow({ app }: Server, args: string[], started = 0) {
    const lines: string[] = []
    const code = await runCli(
        ['run', ...args],
        { GRANT_CONTEXT: github.runs[started]?.inputs.grant_context },
        {
            out: (line) => lines.push(line),
            err: (line) => lines.push(line),
            fetch: async (url, init) => app.request(url, init)
        },
        '0.0.0'
    )

    return { code, output: lines.join('\n') }
}

/** The database's clock cannot be moved, so what a scan compares with it is. */
export const lookIsDue = () => exec(`UPDATE run SET next_reconcile_at = '${LONG_AGO}'`)
export const limitHasPassed = () =>
    exec(`UPDATE run SET next_reconcile_at = '${LONG_AGO}', timeout_at = '${LONG_AGO}'`)
