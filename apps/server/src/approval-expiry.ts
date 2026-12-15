// SPDX-License-Identifier: Apache-2.0
// Release overdue approval locks even when nobody presses an action again (.plan/10 §12.1).

import type { RunStore } from '@grantgate/db'
import { createScheduler, SCHEDULER_POLL_MS, type ScheduledTask } from './scheduler.ts'

const BATCH_SIZE = 200

export function approvalExpiry(store: Pick<RunStore, 'expireDueApprovals'>): ScheduledTask {
    return {
        name: 'run.approval_expiry',
        everyMs: 15_000,
        async run(now) {
            await store.expireDueApprovals(now, BATCH_SIZE)
        }
    }
}

/** Keep approval lock cleanup independent of slower worker maintenance. */
export function startMaintenance(
    store: Pick<RunStore, 'expireDueApprovals'>,
    options: Parameters<typeof createScheduler>[0]
) {
    const maintenance = createScheduler(options)
    const approvals = createScheduler({ ...options, tasks: [approvalExpiry(store)] })
    maintenance.start(SCHEDULER_POLL_MS)
    approvals.start(SCHEDULER_POLL_MS)
    return { maintenance, approvals }
}
