// SPDX-License-Identifier: Apache-2.0
// Project role bindings (.plan/10 §5.2, 12 §12.1): which project roles a member of the organization holds in a
// project, until when. Org roles stay with Better Auth's members; owners and admins need no binding.

import type { ProjectRole } from '@grantgate/config-model'
import type { OrgScope } from '@grantgate/core'

export interface RoleBindingRow {
    userId: string
    role: ProjectRole
    /** Null: until removed. */
    expiresAt: Date | null
    createdBy: string | null
    createdAt: Date
}

export interface ProjectRolesWrite {
    projectId: string
    userId: string
    /** Every role the user holds in the project afterwards: an empty list removes them all. */
    roles: readonly ProjectRole[]
    expiresAt: Date | null
    /** One fresh id per role, from the IdGenerator. */
    ids: readonly string[]
    by: string
    now: Date
}

export interface ProjectRoleStore {
    /** The roles a user holds in a project now: bindings past their expiry grant nothing. */
    projectRolesOf(scope: OrgScope, projectId: string, userId: string, now: Date): Promise<ProjectRole[]>
    /** Every binding of a project in force now, by user then role. */
    listProjectRoles(scope: OrgScope, projectId: string, now: Date): Promise<RoleBindingRow[]>
    /** Replaces the user's roles in the project, all at once. */
    setProjectRoles(scope: OrgScope, write: ProjectRolesWrite): Promise<void>
}
