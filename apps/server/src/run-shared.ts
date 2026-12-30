// SPDX-License-Identifier: Apache-2.0
// What starting a run, deciding on one and sending one must judge and answer alike.

import { permissionsOfOrgRole, permissionsOfProjectRoles } from '@grantgate/auth'
import { type Action, confirmationAsked, type Environment, type ProjectRole } from '@grantgate/config-model'
import { type CalendarState, type TOO_MUCH_TOGETHER, type TooLarge, tooLargeSaid } from '@grantgate/core'
import type { GuardedCallbackResultStore, RunRow } from '@grantgate/db'
import { said, type Words } from '@grantgate/words'
import type { Context, MiddlewareHandler } from 'hono'
import { type OrgAccess, type OrgAuth, orgAccess } from './org-access.ts'
import { type Problem, problem } from './problem.ts'

/** Who to ask when a run holds its lock and has not been sent to a provider (12 §12.3). */
export const mayCancel = 'its requester, a project admin or an organization owner or admin can cancel it'

/**
 * No write takes an account id that is not stored as Grant writes ids, however often it is sent: the person is
 * told so, not that the run is busy. `meanwhile` says what else can end the run, and `id` names the whole.
 */
export function unusableId(id: 'run.unusable_id.start' | undefined, meanwhile: string): Problem {
    const text = {
        title: 'Your account id cannot be used',
        detail: `Nothing was recorded, and sending it again will not help: the id of your account is not stored the way Grant writes ids, as imported data may not be, so Grant cannot use it. Ask a Grant administrator to correct your account. ${meanwhile}`
    }

    return { status: 409, code: 'run.unusable_id', ...(id ? said(id, text) : text) }
}

/** Who may not run anything in a project, as a button says it and a start does. */
export const NEEDS_ACTION_RUN = said('auth.forbidden.action_run', {
    title: 'Needs action.run',
    detail: 'Ask a project admin for a role that can run actions in this project.'
})

export function runView(run: Pick<RunRow, 'id' | 'number' | 'status' | 'version'>) {
    return { id: run.id, number: run.number, status: run.status, version: run.version }
}

/** Only under these does the calendar change with time, and so need the database's clock. */
export const hasCalendarPolicy = (environment: Pick<Environment, 'policies'> | null) =>
    environment !== null &&
    (environment.policies.freeze.length > 0 ||
        environment.policies.freezeDates.length > 0 ||
        environment.policies.businessHours !== null)

/**
 * Why an action is unavailable for a release, and what to do about it. `inDraft`: the reader is writing the
 * configuration that was judged, which they have not published.
 */
export function unavailable(
    {
        expressionError,
        detail,
        tooLarge
    }: {
        expressionError?: string
        detail?: typeof TOO_MUCH_TOGETHER
        tooLarge?: TooLarge
    },
    inDraft = false
) {
    const title = 'Action unavailable'
    // A condition that could not be judged is for a builder to correct: nothing the person who pressed can
    // refresh or choose would change it.
    if (tooLarge) {
        return said(`run.unavailable.${tooLarge.advice ? 'too_large_release' : 'too_large_given'}`, {
            params: { field: tooLarge.field },
            title,
            detail: tooLargeSaid(tooLarge)
        })
    }
    if (detail) {
        return said(inDraft ? 'run.unavailable.too_much_draft' : 'run.unavailable.too_much', {
            title,
            detail: `${detail} ${inDraft ? 'Simplify them in the draft.' : 'Ask a project builder to simplify them.'}`
        })
    }
    if (expressionError) {
        return said(inDraft ? 'run.unavailable.broken_draft' : 'run.unavailable.broken', {
            params: { code: expressionError },
            title,
            detail: `The condition of this action is broken: for this release it could not be evaluated, or did not give true or false (${expressionError}). ${inDraft ? 'Correct it in the draft.' : 'A project builder has to correct it and publish.'}`
        })
    }

    return said('run.unavailable.state', {
        title,
        detail: 'Refresh the release, or choose an action available for its current status and environment.'
    })
}

const asciiJsonString = (value: string) =>
    JSON.stringify(value).replace(
        /[\u007f-\uffff]/g,
        (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
    )

/**
 * What a start is to be confirmed with in X-Grant-Confirm (12 §14): nothing, `yes`, or what the person types,
 * as it is or as `headerValue`, which a header can carry. `reasonRequired`: a reason has to come with it.
 */
export function confirmationOf(...asked: Parameters<typeof confirmationAsked>) {
    const { confirm, reasonRequired } = confirmationAsked(...asked)
    const sent =
        confirm?.kind === 'typed'
            ? { ...confirm, headerValue: asciiJsonString(confirm.expected) }
            : confirm && { ...confirm, headerValue: 'yes' as const }

    return { confirm: sent, reasonRequired }
}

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
 * For a route, after its body limit: the session is read again once the whole body is in. A sender may hold a
 * body back for as long as the server waits for a request, long enough for the proof the session had when it
 * was first read to be withdrawn, or to run out (12 §6).
 */
export const accessOnceSent =
    (auth: OrgAuth, changed: Problem): MiddlewareHandler<{ Variables: { access: OrgAccess } }> =>
    async (c, next) => {
        // A body that fails to arrive is the handler's to answer.
        await c.req.text().catch(() => undefined)
        const renewed = await recheckAccess(c, auth, c.get('access'), changed)
        if (!renewed.ok) return renewed.response
        c.set('access', renewed.access)
        await next()
    }

/**
 * The answer to a write that did not find the session, when the database's clock has not reached that
 * session's start: the server's clock runs ahead, and signing in again would only repeat the refusal.
 * Undefined otherwise, or when the database time cannot be read, for the caller's usual answer.
 */
export async function clockSkewAnswer(
    c: Context,
    store: Pick<GuardedCallbackResultStore, 'databaseTime'>,
    { session }: OrgAccess['session']
) {
    const databaseNow = await store.databaseTime().catch(() => undefined)
    if (!databaseNow || !(session.createdAt.getTime() > databaseNow.getTime())) return undefined
    return problem(
        c,
        {
            status: 503,
            code: 'auth.clock_skew',
            ...said('auth.clock_skew', {
                title: 'The server and database clocks differ',
                detail: 'Nothing was saved: the database’s clock is behind the server’s, so it has not reached the start of your sign-in. Send the same request again in a few seconds, without signing in again. If this keeps happening, ask an administrator to synchronise the server and database clocks.'
            })
        },
        { 'retry-after': '5' }
    )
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
    { freezeReason, ends }: NonNullable<ReturnType<typeof calendarHold>>,
    answer: { title: string; detail: string; words?: Words }
): Problem => ({
    status: 423,
    code: 'run.freeze_active',
    ...answer,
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

/** The project roles a member holds at `at`: a binding that has run out is none. */
export const liveRoles = (
    member: {
        projectRoles: readonly ProjectRole[]
        roleExpiries: Partial<Record<ProjectRole, Date | null>>
    },
    at: Date
) =>
    member.projectRoles.filter((role) => {
        const expires = member.roleExpiries[role]
        return expires === null || (expires !== undefined && expires > at)
    })

/** The roles held, with those that come with them (12 §12). */
export function projectRolesOf(held: readonly ProjectRole[], orgAdmin: boolean): ProjectRole[] {
    const roles = new Set(held)
    if (orgAdmin) roles.add('project_admin')
    if (roles.has('project_admin')) {
        roles.add('builder').add('deployer').add('approver')
    }
    if (roles.size) roles.add('viewer')
    return [...roles]
}

/** Whether a member may run the action now: `action.run`, from any role of theirs, and its run list. */
export function mayRunAction(
    action: Pick<Action, 'guards'>,
    member: { orgRole: string; projectRoles: readonly ProjectRole[]; verifiedEmail: string | null }
) {
    const org = permissionsOfOrgRole(member.orgRole)
    if (!org.has('action.run') && !permissionsOfProjectRoles(member.projectRoles).has('action.run'))
        return false
    return inRunList(action, projectRolesOf(member.projectRoles, org.has('org.manage')), member.verifiedEmail)
}

/** Whether the action's run list names someone with these roles and this verified email. */
export function inRunList(
    action: Pick<Action, 'guards'>,
    roles: readonly ProjectRole[],
    email: string | null
) {
    const allow = action.guards.run
    if (!allow.roles.length && !allow.users.length && !allow.groups.length) {
        return roles.includes('deployer') || roles.includes('project_admin')
    }
    return (
        allow.roles.some((role) => roles.includes(role)) ||
        (email !== null && allow.users.some((user) => user.toLowerCase() === email.toLowerCase()))
    )
}
