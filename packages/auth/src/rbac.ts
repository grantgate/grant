// SPDX-License-Identifier: Apache-2.0
// What an organization role allows (.plan/12 §12.2, §12.3). `owner` and `admin` hold every permission: they
// are implicit `project_admin` of every project in the organization. A `member` may only create projects;
// anything in a project comes from project roles (role bindings, Phase 2).

import { PERMISSIONS, type Permission } from '@grantgate/config-model'

export const ORG_ROLES = ['owner', 'admin', 'member'] as const
export type OrgRole = (typeof ORG_ROLES)[number]

const BY_ROLE: Record<OrgRole, readonly Permission[]> = {
    owner: PERMISSIONS,
    admin: PERMISSIONS,
    member: ['project.create']
}

/**
 * The permissions of a member whose Better Auth role is `role`: one role or several separated by commas, as
 * Better Auth stores them. Roles Grant does not know grant nothing.
 */
export function permissionsOfOrgRole(role: string | null | undefined): ReadonlySet<Permission> {
    const roles = (role ?? '')
        .split(',')
        .map((part) => part.trim())
        .filter((part): part is OrgRole => (ORG_ROLES as readonly string[]).includes(part))

    return new Set(roles.flatMap((known) => BY_ROLE[known]))
}
