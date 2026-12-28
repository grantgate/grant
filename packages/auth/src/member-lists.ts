// SPDX-License-Identifier: Apache-2.0
// The library's lists of members and of invitations hold addresses, and answer any member. Until Grant lists
// them itself, they are for those who manage the organization (12 §12.3, `org.manage`).

import type { Clock } from '@grantgate/core'
import type { GenericEndpointContext } from 'better-auth'
import { APIError } from 'better-auth/api'
import { signedIn } from './passkey-session.ts'
import { permissionsOfOrgRole } from './rbac.ts'

const MEMBERS = '/organization/list-members'
const INVITATIONS = '/organization/list-invitations'

/** For Better Auth's `hooks.before`. `roleOf` reads the role a person holds in an organization now. */
export async function managersList(
    ctx: GenericEndpointContext,
    clock: Clock,
    roleOf: (userId: string, organizationId: string) => Promise<string | null>
) {
    if (ctx.path !== MEMBERS && ctx.path !== INVITATIONS) return

    // What the endpoint reads to choose the organization. In any other shape (a key given twice is a list),
    // the endpoint's own validation refuses the request.
    const slug: unknown = ctx.path === MEMBERS ? ctx.query?.organizationSlug : undefined
    const named: unknown = ctx.query?.organizationId
    if (![slug, named].every((value) => value === undefined || typeof value === 'string')) return

    const current = await signedIn(ctx, clock.now())
    // With no session, the endpoint answers 401 itself.
    if (!current) return

    // The organization the endpoint will list, chosen as it chooses it: by slug where one is given.
    const organizationId = slug
        ? (
              await ctx.context.adapter.findOne<{ id: string }>({
                  model: 'organization',
                  where: [{ field: 'slug', value: slug as string }]
              })
          )?.id
        : (named as string | undefined) || current.session.activeOrganizationId
    // None named and none active: the endpoint refuses that itself, and lists nothing.
    if (!slug && !organizationId) return
    const role = typeof organizationId === 'string' ? await roleOf(current.user.id, organizationId) : null

    if (!permissionsOfOrgRole(role).has('org.manage')) {
        throw new APIError('FORBIDDEN', {
            code: 'auth.forbidden',
            message:
                'Only owners and admins of the organization can list its members and invitations. Ask one of them.'
        })
    }
}
