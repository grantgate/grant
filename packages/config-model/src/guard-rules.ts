// SPDX-License-Identifier: Apache-2.0
// What a run goes through before it is sent, as the configuration says it: who may approve, how many have to,
// and how it is confirmed (12 §14). The server decides by these, and the dashboard says what they come to.

import { parseDuration } from './primitives.ts'
import type { Guardrails } from './references.ts'
import type { Action, Environment, ProjectConfig, Rule } from './schema.ts'

/** 12 §16: what an organization enforces until its own guardrails are stored. */
export const DEFAULT_GUARDRAILS: Guardrails & { requireApprovalForProtectedScope: boolean } = {
    minApprovalsOnProtected: 1,
    preventSelfApprovalOnProtected: true,
    requireApprovalForProtectedScope: true
}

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

/** Whom the configuration names to approve; undefined when it names nobody, and `approver` holders do. */
export function runApproverPrincipals(
    action: Pick<Action, 'guards'>,
    environment: Pick<Environment, 'policies'> | null
) {
    const principals = approverList(action, environment)
    const named =
        principals && (principals.roles.length || principals.users.length || principals.groups.length)

    return named ? principals : undefined
}

/** Whether whoever asks for a run of the action there is kept from approving it. */
export function preventsSelfApproval(
    action: Pick<Action, 'guards'>,
    environment: Pick<Environment, 'protected' | 'policies'> | null
): boolean {
    const actionSelf = action.guards.approvals.preventSelfApproval
    const envSelf = environment?.policies.approvals.preventSelfApproval

    return (
        !!environment?.protected ||
        actionSelf === true ||
        envSelf === true ||
        (actionSelf === undefined && envSelf === undefined)
    )
}

/** Step-up (12 §14.1): a protected environment, or a step-up guard of the action or the environment. */
export const needsStepUp = (
    action: Pick<Action, 'guards'>,
    environment: Pick<Environment, 'protected' | 'policies'> | null
) => Boolean(environment?.protected || action.guards.stepUp || environment?.policies.stepUp)

/**
 * What a start is to be confirmed with (12 §14): nothing, a `dialog`, or `typed`, with what the person types.
 * `reasonRequired`: a reason has to come with it.
 */
export function confirmationAsked(
    action: Pick<Action, 'guards' | 'style'>,
    environment: Pick<Environment, 'name' | 'protected'> | null,
    /** What the rules say of the run: one that warns asks for typing. */
    effects: { visibility: 'available' | 'warned' | 'disabled' | 'hidden' },
    tag: string
) {
    const protectedEnvironment = environment?.protected === true
    const typed =
        effects.visibility === 'warned' ||
        action.guards.confirm === 'typed' ||
        (protectedEnvironment && action.style === 'danger')
    const reasonRequired = typed || action.guards.reasonRequired

    if (typed) {
        const expected = (environment?.name ?? tag).trim()

        return {
            confirm: { kind: 'typed' as const, expected },
            reasonRequired
        }
    }
    const dialog = protectedEnvironment || action.guards.confirm === 'dialog'

    return {
        confirm: dialog ? { kind: 'dialog' as const } : null,
        reasonRequired
    }
}

/** Whether the rule is one to ask for this release in this environment, by its `appliesTo`. */
export function ruleApplies(
    { appliesTo: { releaseTypes, environments } }: Pick<Rule, 'appliesTo'>,
    { release, environment }: { release: { type: string }; environment: { id: string } | null }
) {
    return (
        (releaseTypes.length === 0 || releaseTypes.includes(release.type)) &&
        (environments.length === 0 || (!!environment && environments.includes(environment.id)))
    )
}
