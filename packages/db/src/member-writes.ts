// SPDX-License-Identifier: Apache-2.0
// The writes to a member that could leave an organization with no owner (.plan/12 §11.1). The count of owners
// and the write are one step, so that of two which would leave none between them, one is refused. A member
// who goes with their user or organization is removed by the database itself, and is not held back here.

export interface MemberRow {
    id: string
    organizationId: string
    userId: string
    role: string
    createdAt: Date
}

/** 'last_owner' where the member is left as they were; null where there is no such member. */
export type MemberRemoval = Promise<'removed' | 'last_owner' | null>

/** The row as written, and otherwise as for a removal. */
export type MemberWrite = Promise<MemberRow | 'last_owner' | null>

export interface MemberWrites {
    /** Their roles in the organization's projects go in the same step, so that none waits for them. */
    remove(memberId: string): MemberRemoval
    setRole(memberId: string, role: string): MemberWrite
}

/** Whether `role`, one name or several with commas, holds owner. */
export const holdsOwner = (role: string) => role.split(',').some((name) => name.trim() === 'owner')
