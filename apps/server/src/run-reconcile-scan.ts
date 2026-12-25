// SPDX-License-Identifier: Apache-2.0
// The reconciler's scan (09 §9): puts a `run.reconcile` job on the queue for each run due a look or past its
// time limit, and gives a `run.dispatch` job back to a queued run that lost its own. It only enqueues, one
// open job of each kind per run, so servers that both run it do no harm. No server registers it yet.

import type { IdGenerator } from '@grantgate/core'
import {
    type DueRun,
    type GuardedCallbackResultStore,
    type NewJob,
    type RunStore,
    runJobKey
} from '@grantgate/db'
import type { ScheduledTask } from './scheduler.ts'

export const RUN_RECONCILE_JOB = 'run.reconcile'
export const RECONCILE_SCAN_MS = 30_000
/** Runs put on the queue in one scan; the next starts after them. */
export const RECONCILE_BATCH = 200

/**
 * A second `run.dispatch` job cannot send a run twice: only dispatchRun sends, after a claim that a run which
 * may already have been sent does not give.
 */
function jobFor({ runId, orgId, needs, dispatchAt }: DueRun, id: string, now: Date): NewJob {
    const job = {
        id,
        orgId,
        payload: { runId },
        dedupeKey: runJobKey(runId, needs),
        onDuplicate: 'skip' as const
    }

    if (needs === 'reconcile') return { ...job, type: RUN_RECONCILE_JOB, runAt: now }

    // Still inside its undo window: it is not to leave before that ends.
    return {
        ...job,
        type: 'run.dispatch',
        priority: 10,
        runAt: dispatchAt && dispatchAt > now ? dispatchAt : now
    }
}

export function runReconcileScan(options: {
    store: Pick<RunStore, 'listDueRuns' | 'enqueue'> & Pick<GuardedCallbackResultStore, 'databaseTime'>
    ids: IdGenerator
    batch?: number
}): ScheduledTask {
    const { store, ids, batch = RECONCILE_BATCH } = options
    /** The last run queued; the next scan starts after it, so runs that stay due hide no later one. */
    let after: string | undefined

    return {
        name: RUN_RECONCILE_JOB,
        everyMs: RECONCILE_SCAN_MS,
        async run(now) {
            const due = await store.listDueRuns({ now: await store.databaseTime(), after, limit: batch })

            for (const run of due) {
                // Before its job: one run that cannot be queued must not hold the rest back every time.
                after = run.runId
                await store.enqueue(jobFor(run, ids.next(), now))
            }
            // A short page ends the round: the next scan starts over.
            if (due.length < batch) after = undefined
        }
    }
}
