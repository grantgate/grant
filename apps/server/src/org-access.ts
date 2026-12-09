// SPDX-License-Identifier: Apache-2.0
// Who is asking and with what rights, for routes a signed-in person calls (.plan/12 §12.4): the session,
// the organization it acts in (the active one, or the only one the person belongs to, 09 D-09.7) and the
// permissions their role there gives. Project roles add to this in Phase 2.

import { type Auth, type AuthSession, type Permission, permissionsOfOrgRole } from '@grantgate/auth'
import type { Context } from 'hono'
import { passHeaders } from './headers.ts'
import { problem } from './problem.ts'

export type OrgAuth = Pick<Auth, 'getSession' | 'organizations' | 'memberRole'>

export interface OrgAccess {
    session: AuthSession
    orgId: string
    permissions: ReadonlySet<Permission>
}

const notSignedIn = (c: Context) =>
    problem(c, {
        status: 401,
        code: 'auth.unauthenticated',
        title: 'Not signed in',
        detail: 'Sign in to continue.'
    })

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

    let orgId = session.session.activeOrganizationId

    if (!orgId) {
        const organizations = await auth.organizations(c.req.raw.headers)

        if (organizations === null) {
            return { ok: false, response: notSignedIn(c) }
        }

        if (organizations.length !== 1) {
            return {
                ok: false,
                response: problem(c, {
                    status: 403,
                    code: 'auth.no_organization',
                    title: 'No organization chosen',
                    detail:
                        organizations.length === 0
                            ? 'You are not in an organization yet. Ask an admin of your organization to invite you.'
                            : 'You belong to several organizations: choose one on the home page first.'
                })
            }
        }

        orgId = (organizations[0] as { id: string }).id
    }

    const role = await auth.memberRole(session.user.id, orgId)

    if (role === null) {
        return {
            ok: false,
            response: problem(c, {
                status: 403,
                code: 'auth.no_organization',
                title: 'Not a member',
                detail: 'You are no longer a member of this organization. Choose another one on the home page, or ask to be invited again.'
            })
        }
    }

    return { ok: true, access: { session, orgId, permissions: permissionsOfOrgRole(role) } }
}

export const forbidden = (c: Context, permission: Permission, detail: string) =>
    problem(c, { status: 403, code: 'auth.forbidden', title: `Needs ${permission}`, detail, permission })
