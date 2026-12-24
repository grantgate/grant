// SPDX-License-Identifier: Apache-2.0
// What starting a run and deciding on one must answer alike.

import type { Action, Environment } from '@grantgate/config-model'
import type { CalendarState } from '@grantgate/core'
import type { RunRow } from '@grantgate/db'
import type { Context } from 'hono'
import { type OrgAccess, type OrgAuth, orgAccess } from './org-access.ts'
import { type Problem, problem } from './problem.ts'

export function runView(run: Pick<RunRow, 'id' | 'number' | 'status' | 'version'>) {
    return { id: run.id, number: run.number, status: run.status, version: run.version }
}

/** Step-up (12 §14.1): a protected environment, or a step-up guard of the action or the environment. */
export const needsStepUp = (
    action: Pick<Action, 'guards'>,
    environment: Pick<Environment, 'protected' | 'policies'> | null
) => Boolean(environment?.protected || action.guards.stepUp || environment?.policies.stepUp)

/** Access read again for the same person, organization and session as `first`, or the refusal. */
export async function recheckAccess(c: Context, auth: OrgAuth, first: OrgAccess, changed: Problem) {
    const renewed = await orgAccess(c, auth)
    if (!renewed.ok) return renewed
    const { orgId, session } = renewed.access
    return orgId === first.orgId &&
        session.user.id === first.session.user.id &&
        session.session.id === first.session.session.id &&
        session.session.createdAt.getTime() === first.session.session.createdAt.getTime()
        ? renewed
        : { ok: false as const, response: problem(c, changed) }
}

/**
 * What the calendar of an environment holds a run back with (12 §14.3, §15), or undefined when it does
 * not. There is no break-glass yet, so no freezeBehavior or guard opens a freeze or closed business hours.
 * Outside hours that only require an approval hold nothing back.
 */
export function calendarHold(state: CalendarState) {
    if (state.frozen) {
        const { freezeReason, freezeEndsAt } = state
        return { title: 'The environment is frozen', freezeReason, ends: freezeEndsAt as Date }
    }
    if (state.withinBusinessHours === false && state.outsideHoursPolicy !== 'require_approval')
        return { title: 'Outside business hours', freezeReason: null, ends: null }
    return undefined
}

export const freezeRefusal = (
    { title, freezeReason, ends }: NonNullable<ReturnType<typeof calendarHold>>,
    detail: string
): Problem => ({
    status: 423,
    code: 'run.freeze_active',
    title,
    detail,
    freezeReason,
    freezeEndsAt: ends?.toISOString() ?? null
})

export const calendarUnreadable = (detail: string): Problem => ({
    status: 409,
    code: 'run.policy_unavailable',
    title: 'Calendar policy could not be evaluated',
    detail
})

/** The time a calendar state holds for, as a write's `timeWindow`. */
export const timeWindowOf = ({ validFrom, validUntil }: CalendarState) => ({
    from: validFrom,
    until: validUntil
})
