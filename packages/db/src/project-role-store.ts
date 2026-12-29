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
    /**
     * Write only while the person still has a project_admin binding that ends then (null: never), for a
     * write that was allowed because it gives no more than they held.
     */
    stillAdminUntil?: Date | null
    /**
     * Give the roles only if the person is a member of the organization as they are written, for a grant
     * that was checked before. Removing a member takes their roles with them, and none may come after.
     */
    onlyMember?: boolean
    /**
     * Give the roles only if the person holds none in force in the project as they are written, for a
     * grant to someone who was not among its holders when it was asked for: nothing given since is replaced.
     */
    onlyNew?: boolean
}

export interface ApprovalCandidateRow {
    userId: string
    orgRole: string
    projectRoles: ProjectRole[]
    /** First application-clock millisecond when each listed binding is no longer live. */
    roleExpiries: Partial<Record<ProjectRole, Date | null>>
    verifiedEmail: string | null
}

/** Each joined row represents one member and at most one live user binding. */
export function groupApprovalCandidates(
    rows: readonly (Omit<ApprovalCandidateRow, 'projectRoles' | 'roleExpiries'> & {
        projectRole: string | null
        expiresAt: number | string | null
    })[]
): ApprovalCandidateRow[] {
    const candidates = new Map<string, ApprovalCandidateRow>()
    for (const { userId, orgRole, verifiedEmail, projectRole, expiresAt } of rows) {
        let candidate = candidates.get(userId)
        if (!candidate) {
            candidate = { userId, orgRole, verifiedEmail, projectRoles: [], roleExpiries: {} }
            candidates.set(userId, candidate)
        }
        if (projectRole !== null) {
            const role = projectRole as ProjectRole
            candidate.projectRoles.push(role)
            candidate.roleExpiries[role] = expiresAt === null ? null : new Date(expiresAt)
        }
    }
    return [...candidates.values()]
}

/** What a write of project roles did, for the caller to answer and to record. */
export interface ProjectRolesWriteResult {
    /** False where a precondition did not hold: nothing was written. */
    written: boolean
    /** The live roles the user held before the write, sorted. */
    before: ProjectRole[]
    /** True when what the user holds from the write differs from before: the roles, or when they end. */
    changed: boolean
}

/** A person's account, as the access list shows them: the member, never their token or session. */
export interface ProjectAccessPerson {
    userId: string
    name: string
    email: string
}

export interface ProjectRoleStore {
    /**
     * Read current membership and live bindings together. Use the exact authorized stored IDs on
     * SQLite/D1. Callers must still evaluate approval policy and recheck at the write boundary.
     */
    listApprovalCandidates(
        scope: OrgScope,
        projectId: string,
        now: Date,
        userId?: string
    ): Promise<ApprovalCandidateRow[]>
    /**
     * The member of the organization whose verified email this is, for who writes from chat, where there is
     * no session (12 §10). Compared as stored, in lowercase. Undefined for anyone else.
     */
    memberByVerifiedEmail(scope: OrgScope, email: string): Promise<string | undefined>
    /**
     * The member of the organization whose account email is exactly this, in lowercase as Grant compares
     * emails. Undefined for anyone else, whether or not an account has that email elsewhere.
     */
    memberByEmail(scope: OrgScope, email: string): Promise<ProjectAccessPerson | undefined>
    /**
     * The accounts of these users, by id, in no order; an id without an account is left out. No
     * organization scopes it, so that whoever has left one is still named: pass only ids read from its own
     * rows, or of its members. Bounded in groups for D1's limit on bound values.
     */
    listProjectAccessPeople(ids: readonly string[]): Promise<ProjectAccessPerson[]>
    /** The roles a user holds in a project now: bindings past their expiry grant nothing. */
    projectRolesOf(scope: OrgScope, projectId: string, userId: string, now: Date): Promise<ProjectRole[]>
    /** Every binding of a project in force now, by user then role. */
    listProjectRoles(scope: OrgScope, projectId: string, now: Date): Promise<RoleBindingRow[]>
    /**
     * Replaces the user's roles in the project, all at once. Reports the roles it replaced, read in the
     * same transaction; `written` is false, with nothing written, where `stillAdminUntil`, `onlyMember` or
     * `onlyNew` does not hold.
     */
    setProjectRoles(scope: OrgScope, write: ProjectRolesWrite): Promise<ProjectRolesWriteResult>
}
