// SPDX-License-Identifier: Apache-2.0
// What the scan for run cards reads and writes (.plan/09 §8.1): which runs changed since their cards were
// looked at, and the job each such change gets.

import type { NewJob } from './store.ts'

/** The `instance_setting` row that keeps since when runs' news is posted, as milliseconds. */
export const RUN_CARDS_SINCE = 'run_cards_since'

export interface DueRunCard {
    orgId: string
    runId: string
    /** The version seen: marking it leaves a later change due. */
    version: number
    /** When the run ended, else started, else last changed, by the clock of the server that wrote it. */
    newsAt: Date
}

export interface RunCardScanStore {
    /**
     * Since when runs' news is posted: the database's time at the first call, the same for every later one and
     * every server, so that what happened before any run was posted is not told now.
     */
    runCardsSince(): Promise<Date>
    /** Runs that changed since their cards were looked at, the newest news first, from after `after`. */
    listDueRunCards(query: {
        after?: Pick<DueRunCard, 'newsAt' | 'runId'>
        limit: number
    }): Promise<DueRunCard[]>
    /**
     * Marks the run's version as looked at, and queues `job`, if any, in the same write. False when it was
     * marked already, as by another server: the job is then not queued.
     */
    markRunCard(card: Pick<DueRunCard, 'orgId' | 'runId' | 'version'>, job: NewJob | null): Promise<boolean>
}
