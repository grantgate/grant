// SPDX-License-Identifier: Apache-2.0
// End a run the dispatch preflight refused, as never sent (10 §12.1). A freeze or closed hours end it too:
// no run waits in `blocked` yet, and one that kept its lock through a freeze would block others.

import type { GuardedCallbackResultStore, RunStore } from '@grantgate/db'
import { logFields } from './error-text.ts'
import type { DispatchRefusal } from './run-dispatch-preflight.ts'

export interface RunRefusalOptions {
    store: Pick<RunStore, 'transition'> & Pick<GuardedCallbackResultStore, 'databaseTime' | 'getRunDetail'>
    log?: { error(message: string): void }
}

/**
 * One write, won only while the run is still queued at the judged version: it becomes `dispatch_failed`, so
 * its lock is released, and keeps no callback credential, so the `after_failure` rerun rule passes over it.
 *
 * `moved`: something wrote the run since it was judged, and nothing was written here. `retry`: the write
 * failed, and may or may not be stored. For both, run the preflight again: it says where the run stands.
 */
export async function endRefusedRun(
    { store, log }: RunRefusalOptions,
    { runId, expectedVersion, code, message, instant, words }: DispatchRefusal
): Promise<'ended' | 'moved' | 'retry'> {
    const error = { code, message, ...(instant && { instant }), ...(words && { words }) }
    try {
        const run = await store.getRunDetail(runId)
        // The run's own times are the application's, whose clock may be ahead: it does not end before them.
        let now = await store.databaseTime()
        for (const time of [run?.createdAt, run?.updatedAt]) if (time && time > now) now = time
        const ended = await store.transition({
            id: runId,
            from: ['queued'],
            to: 'dispatch_failed',
            now,
            expectedVersion,
            patch: {
                dispatchUncertain: false,
                finishedAt: now,
                result: { error },
                callbackTokenHash: null,
                callbackTokenExpiresAt: null,
                timeoutAt: null,
                nextReconcileAt: null
            },
            events: [
                {
                    type: 'status_changed',
                    fromStatus: 'queued',
                    toStatus: 'dispatch_failed',
                    actor: 'system',
                    payload: { error }
                }
            ]
        })
        return ended ? 'ended' : 'moved'
    } catch (failure) {
        log?.error(`could not end refused run ${runId}: ${JSON.stringify(logFields(failure))}`)
        return 'retry'
    }
}
