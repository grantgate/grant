// SPDX-License-Identifier: Apache-2.0
// What can be said of a run with no start time. A send whose answer was lost leaves none either, so "never
// ran" is said only where the way it ended proves it (10 §12).

import { TERMINAL_RUN_STATUSES, UNSTARTED_RUN_STATUSES } from '@grantgate/config-model'
import type { RunRow } from '../api.ts'

/** A run's own page also knows how it failed: the list is not told. */
type Told = Pick<RunRow, 'status' | 'dispatchUncertain' | 'approvals'> & {
    result?: { error?: { code?: string } } | null
}

/** `never`: nothing was sent. `not-yet`: it may still be. `not-known`: the provider may have run it. */
export function unstartedRun({ status, dispatchUncertain, approvals, result }: Told) {
    if (dispatchUncertain) return 'not-known'
    // Still short of approvals when cancelled, it was never queued.
    const unqueued = status === 'cancelled' && approvals.recorded < approvals.required
    if (status === 'rejected' || status === 'expired' || unqueued) return 'never'
    // A failed dispatch sent nothing, unless Grant gave up looking for what it may have sent.
    if (status === 'dispatch_failed' && result !== undefined)
        return result?.error?.code === 'correlation_timeout' ? 'not-known' : 'never'

    const waits = status === 'queued' || (UNSTARTED_RUN_STATUSES as readonly string[]).includes(status)

    return waits ? 'not-yet' : 'not-known'
}

export const isOver = (status: RunRow['status']) =>
    (TERMINAL_RUN_STATUSES as readonly string[]).includes(status)

export const whyNotKnown = ({ dispatchUncertain }: Pick<RunRow, 'dispatchUncertain'>) =>
    dispatchUncertain
        ? 'It was sent and no answer came back'
        : 'The list does not say whether it reached the provider'
