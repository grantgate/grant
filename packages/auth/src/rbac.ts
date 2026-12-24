// SPDX-License-Identifier: Apache-2.0
// What an organization role allows (.plan/12 §12.2, §12.3). `owner` and `admin` hold every permission: they
// are implicit `project_admin` of every project in the organization. A `member` may only create projects;
// anything in a project comes from project roles (role bindings, 12 §12.1–§12.3).

import { PERMISSIONS, type Permission, PROJECT_ROLES, type ProjectRole } from '@grantgate/config-model'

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

/**
 * What each project role allows in its project (12 §12.3). The limited cells (P3–P5) are given here and
 * narrowed where they apply: a builder's publish by config change approval, a deployer's cancel to its own
 * runs, a builder's secrets to those protected environments do not use. `viewer` reads, as every member does.
 */
const BY_PROJECT_ROLE: Record<ProjectRole, readonly Permission[]> = {
    project_admin: [
        'project.configure',
        'project.publish',
        'project.access.manage',
        'release.create',
        'action.run',
        'run.approve',
        'run.cancel',
        'run.takeover',
        'audit.read',
        'audit.export',
        'secret.write',
        'token.manage'
    ],
    builder: ['project.configure', 'project.publish', 'release.create', 'audit.read', 'secret.write'],
    deployer: ['release.create', 'action.run', 'run.cancel'],
    approver: ['run.approve', 'audit.read'],
    viewer: []
}

/**
 * Of the roles a member holds in a project, those that cancel a run someone else started. A deployer's
 * `run.cancel` covers only their own runs (P4 in 12 §12.3), which a set of permissions cannot say.
 */
export function rolesCancellingOthers(held: readonly ProjectRole[]): ProjectRole[] {
    return held.filter((role) => role !== 'deployer' && permissionsOfProjectRoles([role]).has('run.cancel'))
}

/** The permissions of project roles, together (a user may hold several, 12 §12.2). Unknown roles grant nothing. */
export function permissionsOfProjectRoles(roles: readonly string[]): ReadonlySet<Permission> {
    return new Set(
        roles
            .filter((role): role is ProjectRole => (PROJECT_ROLES as readonly string[]).includes(role))
            .flatMap((role) => BY_PROJECT_ROLE[role])
    )
}
