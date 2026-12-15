// SPDX-License-Identifier: Apache-2.0

import { MAX_RUN_APPROVALS, type RunStatus } from '@grantgate/config-model'

export type RunApprovalDecision = 'approved' | 'rejected'

export type RunApprovalOutcome =
    | {
          kind:
              | 'closed'
              | 'expired'
              | 'ineligible'
              | 'already_approved'
              | 'invalid_policy'
              | 'invalid_decision'
      }
    | { kind: 'record'; status: 'awaiting_approval' | 'queued' | 'rejected'; approvals: number }

const timestamp = (value: unknown): number => {
    try {
        return Date.prototype.getTime.call(value)
    } catch {
        return NaN
    }
}

/**
 * Decide against one snapshot of a run and its standard votes. A writer must enforce step-up
 * and evaluate with the current clock at the write boundary, not the request arrival time.
 * Serialize the write with the inputs that determine eligibility, policy and vote history, or
 * atomically compare all of them and re-evaluate with a fresh clock on conflict.
 * `queued` is the quorum result only; dispatch and calendar guards still apply before enqueue.
 */
export function decideRunApproval(input: {
    status: RunStatus
    required: number
    expiresAt: Date | null
    /** Current time at the decision write boundary. */
    now: Date
    approverId: string
    decision: RunApprovalDecision
    /** User IDs eligible for standard approval in the current snapshot. */
    eligible: ReadonlySet<string>
    /** User IDs with a recorded standard approval for this run, excluding other kinds. */
    standardApprovedBy: readonly string[]
}): RunApprovalOutcome {
    const { status, required, expiresAt, now, approverId, decision, eligible, standardApprovedBy } = input
    if (status !== 'awaiting_approval') return { kind: 'closed' }
    const deadline = timestamp(expiresAt)
    const received = timestamp(now)
    if (
        !Number.isFinite(deadline) ||
        !Number.isFinite(received) ||
        !Number.isInteger(required) ||
        required < 1 ||
        required > MAX_RUN_APPROVALS
    ) {
        return { kind: 'invalid_policy' }
    }
    if (received >= deadline) return { kind: 'expired' }
    if (!eligible.has(approverId)) return { kind: 'ineligible' }
    if (decision !== 'approved' && decision !== 'rejected') return { kind: 'invalid_decision' }

    const liveApprovals = new Set(standardApprovedBy.filter((id) => eligible.has(id)))
    if (liveApprovals.has(approverId)) return { kind: 'already_approved' }
    if (decision === 'rejected') return { kind: 'record', status: 'rejected', approvals: liveApprovals.size }
    liveApprovals.add(approverId)
    return {
        kind: 'record',
        status: liveApprovals.size >= required ? 'queued' : 'awaiting_approval',
        approvals: liveApprovals.size
    }
}
