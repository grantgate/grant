// SPDX-License-Identifier: Apache-2.0
// Who is asking and with what rights, for routes a signed-in person calls (.plan/12 §12.4): the session,
// the organization it acts in (the active one, or the only one the person belongs to, 09 D-09.7) and the
// permissions their role there gives. In a project, the roles they hold there add to those (12 §12.4).

import {
    type Auth,
    type AuthSession,
    actsForAnother,
    type Permission,
    permissionsOfOrgRole,
    permissionsOfProjectRoles,
    SESSION,
    SESSION_CHANGED
} from '@grantgate/auth'
import type { ProjectRoleStore } from '@grantgate/db'
import { said, type Words } from '@grantgate/words'
import type { Context } from 'hono'
import { passHeaders } from './headers.ts'
import { type Problem, problem } from './problem.ts'

export type OrgAuth = Pick<Auth, 'getSession' | 'organizations' | 'memberRole' | 'stepUpLacks'>

export interface OrgAccess {
    session: AuthSession
    orgId: string
    orgRole: string
    permissions: ReadonlySet<Permission>
}

export const notSignedIn = (c: Context) =>
    problem(c, {
        status: 401,
        code: 'auth.unauthenticated',
        ...said('auth.unauthenticated.continue', { title: 'Not signed in', detail: 'Sign in to continue.' })
    })

/** The answer to a request made for someone who is no longer the one signed in. */
export const sessionChanged = (c: Context) =>
    problem(c, {
        status: 409,
        code: SESSION_CHANGED.code,
        title: SESSION_CHANGED.title,
        detail: SESSION_CHANGED.message,
        words: SESSION_CHANGED.words
    })

/**
 * The organization a session works in: the active one while the person is still a member of it, else their
 * only one, else none (09 D-09.7). /me and every organization route decide the same way.
 */
export function workingOrganization(active: string | null, organizations: readonly { id: string }[]) {
    const ids = organizations.map((organization) => organization.id)
    const chosen = active?.toLowerCase()

    if (chosen && ids.includes(chosen)) {
        return chosen
    }

    return ids.length === 1 ? (ids[0] as string) : null
}

/**
 * The organization a page acts for, when it says so (`X-Grant-Organization`). Every tab shares the session,
 * and so its working organization: a page opened in one organization must not read or write another's
 * project of the same slug after a switch made elsewhere (09 D-09.27).
 */
export const ORGANIZATION_HEADER = 'x-grant-organization'

const NOWHERE = 'No organization to work in'

const noOrganization = (c: Context, answer: { title: string; detail: string; words: Words }) =>
    problem(c, { status: 403, code: 'auth.no_organization', ...answer })

/**
 * What a member of the organization may do there, or null for anyone else. The one answer to whether someone
 * is a member, for a session (`orgAccess`) and for who writes from chat.
 */
export async function memberAccess(auth: Pick<OrgAuth, 'memberRole'>, userId: string, orgId: string) {
    const role = await auth.memberRole(userId, orgId)

    return role === null ? null : { orgId, orgRole: role, permissions: permissionsOfOrgRole(role) }
}

/** The answer to a person who stopped being a member while their request ran. */
export const removedMeanwhile = (c: Context) =>
    noOrganization(
        c,
        said('auth.no_organization.removed', {
            title: NOWHERE,
            detail: 'You are no longer a member of this organization. Choose another one on the Organizations page, or ask to be invited again.'
        })
    )

/** The caller's access, or the response that refuses them. */
export async function orgAccess(
    c: Context,
    auth: OrgAuth
): Promise<{ ok: true; access: OrgAccess } | { ok: false; response: Response }> {
    const { session, headers } = await auth.getSession(c.req.raw.headers)
    passHeaders(c, headers)

    if (!session) {
        return { ok: false, response: notSignedIn(c) }
    }

    if (actsForAnother(c.req.raw.headers, session.user.id)) {
        return { ok: false, response: sessionChanged(c) }
    }

    const organizations = await auth.organizations(c.req.raw.headers)

    // Signed out in another tab since the session was read.
    if (organizations === null) {
        return { ok: false, response: notSignedIn(c) }
    }

    const active = session.session.activeOrganizationId
    const orgId = workingOrganization(active, organizations)
    const expected = c.req.header(ORGANIZATION_HEADER)?.toLowerCase()

    if (expected && expected !== orgId) {
        return {
            ok: false,
            response: problem(c, {
                status: 409,
                code: 'auth.organization_changed',
                ...said('auth.organization_changed.session', {
                    title: 'Working in another organization',
                    detail: 'This session no longer works in the organization the request was made for.',
                    hint: 'Choose that organization on the Organizations page again, or open the page anew.'
                }),
                organizationId: orgId
            })
        }
    }

    if (!orgId) {
        return {
            ok: false,
            response: noOrganization(
                c,
                organizations.length === 0
                    ? said('auth.no_organization.none', {
                          title: NOWHERE,
                          detail: 'You are not in an organization yet. Ask an admin of your organization to invite you.'
                      })
                    : active
                      ? said('auth.no_organization.chosen', {
                            title: NOWHERE,
                            detail: 'You are no longer a member of the organization you chose. Choose another one on the home page.'
                        })
                      : said('auth.no_organization.several', {
                            title: NOWHERE,
                            detail: 'You belong to several organizations: choose one on the home page first.'
                        })
            )
        }
    }

    const member = await memberAccess(auth, session.user.id, orgId)

    // Removed from it since the list was read.
    if (member === null) {
        return { ok: false, response: removedMeanwhile(c) }
    }

    return { ok: true, access: { session, ...member } }
}

export type ProjectRoles = Pick<ProjectRoleStore, 'projectRolesOf'>

/**
 * The caller's access in one project of their organization: what their organization role allows, and what
 * the project roles they hold there now allow (12 §12.4 step 3). Expired bindings grant nothing.
 */
export async function inProject(
    access: OrgAccess,
    roles: ProjectRoles,
    projectId: string,
    now: Date
): Promise<OrgAccess> {
    const held = await roles.projectRolesOf({ orgId: access.orgId }, projectId, access.session.user.id, now)

    return held.length === 0
        ? access
        : { ...access, permissions: new Set([...access.permissions, ...permissionsOfProjectRoles(held)]) }
}

const NEEDS = `needs a passkey confirmation from the last ${SESSION.freshSeconds / 60} minutes`

/** The answer to what needs step-up (12 §6): `what` names it, `then` says what to do once confirmed. */
export const stepUpRequired = (what: string, then: string): Problem => ({
    status: 403,
    code: 'auth.step_up_required',
    title: 'Confirm with your passkey',
    detail: `${what} ${NEEDS}. Confirm with your passkey, then ${then}.`
})

/**
 * The same, as this person can act on it: they confirm, add a passkey first, or learn that this server
 * cannot take one. Nothing else meets step-up. `refused` is false where only a read asks what a request
 * would be answered.
 */
export async function stepUpRefusal(
    auth: Pick<OrgAuth, 'stepUpLacks'>,
    userId: string,
    what: string,
    then: string,
    refused = true,
    /** Set by who has the sentence for a server that takes no passkey; its reason is the server's own. */
    of?: 'config' | 'invite' | 'admin' | 'older_release' | 'limits' | 'secret' | 'address' | 'decision'
): Promise<Problem> {
    const lacks = await auth.stepUpLacks(userId, refused)

    if (lacks === 'confirmation') return stepUpRequired(what, then)

    if (lacks === 'passkey') {
        return {
            status: 403,
            code: 'auth.passkey_required',
            title: 'Add a passkey first',
            detail: `${what} ${NEEDS}, and you have no passkey yet. Add one on the Passkeys page of the dashboard (/account/passkeys), then confirm with it and ${then}.`
        }
    }

    const why = lacks.unavailable
    const title = 'Passkeys are not available'
    const detail = `${what} ${NEEDS}, and this server cannot take one: ${why}. Ask whoever runs Grant to fix that.`
    const params = { minutes: SESSION.freshSeconds / 60, why }

    return {
        status: 403,
        code: 'auth.passkey_unavailable',
        title,
        detail,
        ...(of && said(`auth.passkey_unavailable.${of}`, { params, title, detail }))
    }
}

/** A step-up refusal with the id of what it was asked for. A server that takes no passkey says why itself. */
export function wordedStepUp(
    problem: Problem,
    of: 'decision' | 'start' | 'secret' | 'address' | 'limits' | 'invite' | 'admin' | 'older_release'
): Problem {
    const params = { minutes: SESSION.freshSeconds / 60 }
    const text = { params, title: problem.title, detail: problem.detail }
    if (problem.code === 'auth.step_up_required') {
        return { ...problem, ...said(`auth.step_up_required.${of}`, text) }
    }
    if (problem.code === 'auth.passkey_required') {
        return { ...problem, ...said(`auth.passkey_required.${of}`, text) }
    }

    return problem
}

export const forbidden = (c: Context, permission: Permission, detail: string, words?: Words) =>
    problem(c, {
        status: 403,
        code: 'auth.forbidden',
        title: `Needs ${permission}`,
        detail,
        permission,
        ...(words && { words })
    })
