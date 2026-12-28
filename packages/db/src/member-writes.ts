// SPDX-License-Identifier: Apache-2.0
// The writes to a member (.plan/12 §11.1). An organization keeps an owner: the count of owners and the write
// are one step, so that of two which would leave none between them, one is refused. A member's project roles
// begin and end with them. A member who goes with their user or organization is removed by the database
// itself, and is not held back here.

import type { ProjectRole } from '@grantgate/config-model'

export interface MemberRow {
    id: string
    organizationId: string
    userId: string
    role: string
    createdAt: Date
}

/** A project where the member held roles in force, and those roles. */
export interface MemberProjectRoles {
    projectId: string
    /** Every role they held there, in force, before the write took them. */
    roles: ProjectRole[]
}

/** Whose project roles a write took away, and in which projects. */
export interface MemberRoles {
    organizationId: string
    userId: string
    projects: MemberProjectRoles[]
}

/** A member who is gone, the role they held, and the project roles that went with them. */
export interface MemberRemovalResult extends MemberRoles {
    role: string
}

/** 'last_owner' where the member is left as they were; null where there is no such member. */
export type MemberRemoval = Promise<MemberRemovalResult | 'last_owner' | null>

/** The row as written, the role it held before, and whether the stored role changed. */
export interface MemberRoleWrite {
    member: MemberRow
    before: string
    changed: boolean
}

/** The row as written and changed, and otherwise as for a removal. */
export type MemberWrite = Promise<MemberRoleWrite | 'last_owner' | null>

export interface MemberWrites {
    /** A new member holds no project role: what an earlier membership left behind goes in the same step. */
    add(member: MemberRow, now: Date): Promise<MemberRoles>
    /** Their roles in the organization's projects go in the same step, so that none waits for them. */
    remove(memberId: string, now: Date): MemberRemoval
    setRole(memberId: string, role: string): MemberWrite
}

/** Whether `role`, one name or several with commas, holds owner. */
export const holdsOwner = (role: string) => role.split(',').some((name) => name.trim() === 'owner')
