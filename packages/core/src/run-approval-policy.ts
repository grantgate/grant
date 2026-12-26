// SPDX-License-Identifier: Apache-2.0

import { type Action, type Environment, type ProjectConfig, parseDuration } from '@grantgate/config-model'
import { DEFAULT_GUARDRAILS } from './guardrails.ts'

const MIN_EXPIRY_MS = 60_000
const DEFAULT_EXPIRY_MS = 86_400_000
const MAX_EXPIRY_MS = 30 * DEFAULT_EXPIRY_MS

/** The list that says who may approve a run of the action there: its own, or else the environment's. */
export const approverList = (
    action: Pick<Action, 'guards'>,
    environment: Pick<Environment, 'policies'> | null
) => action.guards.approve ?? environment?.policies.approvals.approvers

/** Where the action is run: in its environments, or without one where it names none. */
export function actionPlaces(
    config: Pick<ProjectConfig, 'environments'>,
    action: Pick<Action, 'availability'>
) {
    const ids = new Set(action.availability.environments)

    return ids.size ? config.environments.filter(({ id }) => ids.has(id)) : [null]
}

/** Resolve approval requirements without choosing the clock that starts the deadline. */
export function runApprovalRequirement(
    action: Pick<Action, 'guards'>,
    environment: Pick<Environment, 'protected' | 'policies'> | null,
    ruleRequiresApproval: boolean
): { required: number; durationMs: number | null } {
    const actionApproval = action.guards.approvals
    const environmentApproval = environment?.policies.approvals
    const required = Math.max(
        environment?.protected ? (DEFAULT_GUARDRAILS.minApprovalsOnProtected ?? 1) : 0,
        actionApproval.required ?? 0,
        environmentApproval?.required ?? 0,
        ruleRequiresApproval ? 1 : 0
    )
    if (required === 0) return { required, durationMs: null }
    const configured = actionApproval.expiresAfter ?? environmentApproval?.expiresAfter
    const duration = configured === undefined ? undefined : parseDuration(configured)
    const durationMs =
        duration !== undefined && duration >= MIN_EXPIRY_MS && duration <= MAX_EXPIRY_MS
            ? duration
            : DEFAULT_EXPIRY_MS
    return { required, durationMs }
}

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
