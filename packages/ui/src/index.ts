// SPDX-License-Identifier: Apache-2.0
// Design system: tokens and React components (.plan/06).

import type { RunStatus } from '@grantgate/config-model'

/** Status tone used by StatusBadge. Status is never shown by color alone (06 §2.5). */
export const STATUS_TONE: Record<
    RunStatus,
    'success' | 'failure' | 'running' | 'awaiting' | 'blocked' | 'neutral'
> = {
    created: 'neutral',
    awaiting_approval: 'awaiting',
    blocked: 'blocked',
    rejected: 'failure',
    expired: 'neutral',
    queued: 'neutral',
    cancelled: 'neutral',
    dispatch_failed: 'failure',
    running: 'running',
    succeeded: 'success',
    failed: 'failure',
    timed_out: 'neutral'
}
