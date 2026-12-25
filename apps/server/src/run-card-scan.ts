// SPDX-License-Identifier: Apache-2.0
// The scan that puts runs on chat cards (09 §8.1, 08 §6–§7): each change of a run gets one `notify.run_card`
// job. It marks and queues in one write, so servers that both run it queue each change once.
//
// Only news is told. A run that ended, started or last changed before the first scan of the database, or over
// a day ago, is marked as looked at without a job: turning cards on, or coming back from a long stop, does not
// flood the channels with old news.
//
// The newest news goes first, and its jobs run behind all other jobs, so that a backlog of run cards holds up
// no release card.

import { type IdGenerator, RUN_CARD_JOB } from '@grantgate/core'
import type { DueRunCard, GuardedCallbackResultStore, NewJob, RunCardScanStore } from '@grantgate/db'
import { CARD_STALE_MS } from './card-delivery.ts'
import { RUN_CARD_PRIORITY } from './run-cards.ts'
import type { ScheduledTask } from './scheduler.ts'

export const RUN_CARD_SCAN = 'run.card_scan'
export const RUN_CARD_SCAN_MS = 5000
/** Runs read at a time. */
export const RUN_CARD_BATCH = 200
/** A scan takes no further page once it has run this long, so that the other scheduled tasks get their turn. */
export const RUN_CARD_ROUND_MS = 1000

export function runCardScan(options: {
    store: RunCardScanStore & Pick<GuardedCallbackResultStore, 'databaseTime'>
    ids: IdGenerator
    batch?: number
    /** A monotonic clock, for how long a scan has run. */
    elapsedMs?: () => number
}): ScheduledTask {
    const { store, ids, batch = RUN_CARD_BATCH, elapsedMs = () => performance.now() } = options

    const jobFor = ({ orgId, runId }: DueRunCard, runAt: Date): NewJob => ({
        id: ids.next(),
        orgId,
        type: RUN_CARD_JOB,
        payload: { runId },
        priority: RUN_CARD_PRIORITY,
        runAt
    })

    return {
        name: RUN_CARD_SCAN,
        everyMs: RUN_CARD_SCAN_MS,
        async run(now) {
            const since = await store.runCardsSince()
            const started = elapsedMs()
            /** The last run looked at: the next page starts after it, so one that cannot be marked hides none. */
            let after: DueRunCard | undefined
            let queued = 0
            let failure: { error: unknown } | undefined

            do {
                const due = await store.listDueRunCards({ after, limit: batch })
                // The database's clock, which also said since when: every server judges alike.
                const judged = await store.databaseTime()

                for (const card of due) {
                    after = card
                    const news =
                        card.newsAt > since && judged.getTime() - card.newsAt.getTime() <= CARD_STALE_MS
                    // A millisecond apart, so that they are taken in the order they are queued in.
                    const job = news ? jobFor(card, new Date(now.getTime() + queued)) : null

                    try {
                        if ((await store.markRunCard(card, job)) && job) queued += 1
                    } catch (error) {
                        failure ??= { error }
                    }
                }
                if (due.length < batch) break
            } while (elapsedMs() - started < RUN_CARD_ROUND_MS)

            // Said once the others are marked: the run stays due, and the next scan tries it again.
            if (failure) throw failure.error
        }
    }
}
