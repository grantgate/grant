// SPDX-License-Identifier: Apache-2.0

import {
    type Action,
    type Environment,
    type ProjectRole,
    preventsSelfApproval,
    runApproverPrincipals
} from '@grantgate/config-model'
import { ORG_ROLES, permissionsOfOrgRole, permissionsOfProjectRoles } from './rbac.ts'

export { preventsSelfApproval, runApproverPrincipals } from '@grantgate/config-model'

interface ApproverCandidate {
    userId: string
    /** The current membership role in the run's organization, or null if no longer a member. */
    orgRole: string | null
    /** Current, unexpired roles in the run's project. */
    projectRoles: readonly ProjectRole[]
    verifiedEmail: string | null
}

/**
 * Evaluate a human candidate against the persisted run actor ID (e.g. `user:<id>`).
 * Team and service principals do not grant eligibility in this slice.
 */
export function isRunApproverEligible(
    action: Pick<Action, 'guards'>,
    environment: Pick<Environment, 'protected' | 'policies'> | null,
    requesterActorId: string,
    candidate: ApproverCandidate
): boolean {
    const { userId, orgRole, projectRoles, verifiedEmail } = candidate
    const membership = orgRole?.split(',').map((role) => role.trim())
    if (!ORG_ROLES.some((role) => membership?.includes(role))) return false

    const orgPermissions = permissionsOfOrgRole(orgRole)
    if (!orgPermissions.has('run.approve') && !permissionsOfProjectRoles(projectRoles).has('run.approve')) {
        return false
    }

    const asked = requesterActorId === `user:${userId}` || requesterActorId === userId
    if (asked && preventsSelfApproval(action, environment)) return false

    const roles = new Set(projectRoles)
    if (orgPermissions.has('org.manage')) roles.add('project_admin')
    if (roles.has('project_admin')) roles.add('approver').add('builder').add('deployer')
    if (roles.size) roles.add('viewer')

    const principals = runApproverPrincipals(action, environment)
    if (!principals) return roles.has('approver')

    return (
        principals.roles.some((role) => roles.has(role)) ||
        (verifiedEmail !== null &&
            principals.users.some((email) => email.toLowerCase() === verifiedEmail.toLowerCase()))
    )
}
