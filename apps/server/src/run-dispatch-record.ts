// SPDX-License-Identifier: Apache-2.0
// The write that records what a provider accepted. Lost, it leaves the run to be looked for, and a run whose
// provider cannot be asked about it is then ended as not started. So it is tried again first.

import type { RunRepository } from '@grantgate/core'
import { logFields } from './error-text.ts'
import { COMPLETE_ATTEMPTS, COMPLETE_RETRY_MS, wait } from './jobs.ts'

export interface RecordingOptions {
    log: { error(fields: object, message: string): void }
    /** The wait between tries. */
    pause?: (ms: number) => Promise<void>
}

/**
 * The runs as dispatchRun is given them: a write that moves a run to `running` or `succeeded` is tried a few
 * times. Where a try was written and only its answer lost, the next does nothing, since the run has left
 * `queued`. (Recording where a run ran after its result keeps its status: written twice, it says the same
 * thing twice.)
 */
export function recording(runs: RunRepository, { log, pause = wait }: RecordingOptions): RunRepository {
    return {
        getRunDetail: (id) => runs.getRunDetail(id),
        appendRunEvent: (id, event, now) => runs.appendRunEvent(id, event, now),
        async transition(change) {
            if (change.to !== 'running' && change.to !== 'succeeded') return runs.transition(change)

            for (let tried = 1; ; tried++) {
                try {
                    return await runs.transition(change)
                } catch (error) {
                    if (tried >= COMPLETE_ATTEMPTS) {
                        log.error(
                            { runId: change.id, externalRef: change.patch?.externalRef, ...logFields(error) },
                            'an accepted run could not be recorded: look for it at the provider before it is run again'
                        )
                        throw error
                    }
                    await pause(COMPLETE_RETRY_MS * tried)
                }
            }
        }
    }
}
