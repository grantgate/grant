// SPDX-License-Identifier: Apache-2.0

import { type Action, type Environment, parseDuration } from '@grantgate/config-model'
import { DEFAULT_GUARDRAILS } from './config-check.ts'

const MIN_EXPIRY_MS = 60_000
const DEFAULT_EXPIRY_MS = 86_400_000
const MAX_EXPIRY_MS = 30 * DEFAULT_EXPIRY_MS

/**
 * The approval count and expiry stored at admission. Expects a validated policy and a valid clock.
 * An absent or unusable duration uses the 24-hour default. This does not decide who may approve.
 */
export function runApprovalPolicy(
    action: Pick<Action, 'guards'>,
    environment: Pick<Environment, 'protected' | 'policies'> | null,
    ruleRequiresApproval: boolean,
    now: Date
): { required: number; expiresAt: Date | null } {
    const actionApproval = action.guards.approvals
    const environmentApproval = environment?.policies.approvals
    const required = Math.max(
        environment?.protected ? (DEFAULT_GUARDRAILS.minApprovalsOnProtected ?? 1) : 0,
        actionApproval.required ?? 0,
        environmentApproval?.required ?? 0,
        ruleRequiresApproval ? 1 : 0
    )
    if (required === 0) return { required, expiresAt: null }
    const configured = actionApproval.expiresAfter ?? environmentApproval?.expiresAfter
    const duration = configured === undefined ? undefined : parseDuration(configured)
    const delay =
        duration !== undefined && duration >= MIN_EXPIRY_MS && duration <= MAX_EXPIRY_MS
            ? duration
            : DEFAULT_EXPIRY_MS
    const expiresAt = new Date(now.getTime() + delay)
    if (!Number.isFinite(expiresAt.getTime()))
        throw new RangeError('Run approval expiry is outside the supported clock range.')
    return { required, expiresAt }
}
