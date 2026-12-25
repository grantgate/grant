// SPDX-License-Identifier: Apache-2.0
// What starting a run, deciding on one and sending one must judge and answer alike.

import { permissionsOfOrgRole, permissionsOfProjectRoles } from '@grantgate/auth'
import type { Action, Environment, ProjectConfig, ProjectRole } from '@grantgate/config-model'
import {
    type ActionRuleEffects,
    actionRuleVersion,
    type CalendarState,
    projectNamespace,
    type ReleaseRecord,
    releaseNamespace
} from '@grantgate/core'
import type { GuardedCallbackResultStore, ProjectRow, RunRow } from '@grantgate/db'
import type { Context } from 'hono'
import { type OrgAccess, type OrgAuth, orgAccess } from './org-access.ts'
import { type Problem, problem } from './problem.ts'

/** Who to ask when a run holds its lock and has not been sent to a provider (12 §12.3). */
export const mayCancel = 'its requester, a project admin or an organization owner or admin can cancel it'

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
            title: 'The server and database clocks differ',
            detail: 'Nothing was saved: the database’s clock is behind the server’s, so it has not reached the start of your sign-in. Send the same request again in a few seconds, without signing in again. If this keeps happening, ask an administrator to synchronise the server and database clocks.'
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

const unavailableReleaseFacts = new Set([
    'deployments',
    'succeededEnvironments',
    'changes',
    'changesTruncated',
    'changedPaths',
    'authors',
    'pullRequests',
    'buildUrl',
    'commit.message'
])

/** What `visibleWhen` and the project rules read for a release in an environment at `now` (07 §8). */
export function runRuleContext({
    release,
    config,
    project,
    environment,
    calendar,
    now
}: {
    release: ReleaseRecord
    config: ProjectConfig
    project: ProjectRow
    environment: Environment | null
    calendar: CalendarState
    now: Date
}) {
    const { commit, version, ...releaseFields } = releaseNamespace(release, config)
    // Do not interpret unavailable history as an empty history, including in CEL presence checks.
    return {
        unavailableReleaseFacts,
        release: {
            ...Object.fromEntries(
                Object.entries(releaseFields).filter(([key]) => !unavailableReleaseFacts.has(key))
            ),
            type: release.releaseTypeId,
            status: release.status,
            revision: BigInt(release.revision),
            version: actionRuleVersion(version),
            commit: { sha: commit.sha, shortSha: commit.shortSha, branch: commit.branch }
        },
        project: projectNamespace({ ...project, slug: config.project.slug }, config),
        environment: environment && {
            id: environment.id,
            name: environment.name,
            order: BigInt(environment.order ?? config.environments.indexOf(environment)),
            protected: environment.protected,
            frozen: calendar.frozen,
            freezeReason: calendar.freezeReason,
            locked: false,
            lockReason: null,
            // True where there are no business hours (07 §4.3).
            withinBusinessHours: calendar.withinBusinessHours ?? true
        },
        now
    }
}

/**
 * Whether one approval is asked for beside the guards: by a rule, or outside business hours, where only
 * `require_approval` lets a run get this far.
 */
export const asksApproval = (effects: ActionRuleEffects, calendar: CalendarState) =>
    effects.requiresApproval || calendar.withinBusinessHours === false
