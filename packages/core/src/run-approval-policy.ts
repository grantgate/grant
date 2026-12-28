// SPDX-License-Identifier: Apache-2.0

import { type Action, type Environment, runApprovalRequirement } from '@grantgate/config-model'

export { approverList, runApprovalRequirement } from '@grantgate/config-model'

/** Resolve the approval deadline when the caller provides the time of admission. */
export function runApprovalPolicy(
    action: Pick<Action, 'guards'>,
    environment: Pick<Environment, 'protected' | 'policies'> | null,
    ruleRequiresApproval: boolean,
    now: Date
): { required: number; expiresAt: Date | null } {
    const { required, durationMs } = runApprovalRequirement(action, environment, ruleRequiresApproval)
    if (durationMs === null) return { required, expiresAt: null }
    const expiresAt = new Date(now.getTime() + durationMs)
    if (!Number.isFinite(expiresAt.getTime()))
        throw new RangeError('Run approval expiry is outside the supported clock range.')
    return { required, expiresAt }
}
