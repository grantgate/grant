// SPDX-License-Identifier: Apache-2.0
// What can be said of a run with no start time, from what is stored of it. A send whose answer was lost
// leaves none either, and who reads that a run never ran may run the action again: so `never` is said only
// where the way it ended proves that nothing was taken on, and `not_known` wherever there is doubt.

import type { RunStatus, RunUnstarted } from '@grantgate/config-model'
import { isPlainRefusal } from './plain-refusal.ts'
import { CANCELLED_UNCONFIRMED } from './run-callback.ts'

export interface StoredRunStart {
    status: RunStatus
    startedAt: Date | null
    dispatchUncertain: boolean
    /** Whether it keeps the hash of its token, which dispatch.ts clears where nothing was sent. */
    keepsToken: boolean
    /** `result.error.code`, and the HTTP status stored beside it. */
    errorCode: string | null
    errorStatus: number | null
    /** Whether Grant knows where it runs at the provider. */
    foundAtProvider: boolean
    /** Whether a report about it came back: whoever sent one got the request. */
    reportedBack: boolean
}

/** Null for a run that has a start time. */
export function runUnstarted(run: StoredRunStart): RunUnstarted | null {
    if (run.startedAt) return null
    // It may be on its way, or there already.
    if (run.dispatchUncertain || run.foundAtProvider || run.reportedBack) return 'not_known'

    switch (run.status) {
        case 'created':
        case 'awaiting_approval':
        case 'blocked':
        case 'queued':
            return 'not_yet'
        case 'rejected':
        case 'expired':
            return run.keepsToken ? 'not_known' : 'never'
        case 'cancelled':
            // Cancelled while nothing said whether it was sent, it may still be working.
            return run.keepsToken || run.errorCode === CANCELLED_UNCONFIRMED ? 'not_known' : 'never'
        case 'dispatch_failed':
            // That the search gave up and found none does not say that none was started.
            if (run.errorCode === 'correlation_timeout') return 'not_known'
            // Nothing left Grant, or the provider answered that it would not.
            return !run.keepsToken || isPlainRefusal(run.errorStatus) ? 'never' : 'not_known'
        default:
            // It ran, or may have: each of these follows a send, and should have a start time.
            return 'not_known'
    }
}
