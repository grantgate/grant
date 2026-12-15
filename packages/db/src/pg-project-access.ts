// SPDX-License-Identifier: Apache-2.0

import { sql } from 'drizzle-orm'
import { isUuid } from './config-store.ts'
import type { Tx } from './pg-store.ts'
import { roleBinding } from './schema/pg.ts'
import type { ProjectAccessSnapshot } from './store.ts'

/** Hold the membership row through the write. Auth may modify it without the project writer lock. */
export async function lockMatchingProjectMember(tx: Tx, orgId: string, access: ProjectAccessSnapshot) {
    if (!isUuid(access.userId)) return false
    const membership = await tx.execute<{ role: string }>(sql`
        SELECT role FROM auth_member WHERE organization_id = ${orgId}::uuid
        AND user_id = ${access.userId}::uuid FOR SHARE`)
    return membership.rows[0]?.role === access.orgRole
}

/** Call in READ COMMITTED, after taking the project row lock shared with project role writers. */
export async function matchesProjectRoles(
    tx: Tx,
    scope: { orgId: string; projectId: string },
    access: ProjectAccessSnapshot,
    checkedAt: Date
) {
    const held = await tx
        .select({ role: roleBinding.role })
        .from(roleBinding)
        .where(sql`org_id = ${scope.orgId}::uuid AND project_id = ${scope.projectId}::uuid
            AND subject_type = 'user' AND subject_id = ${access.userId}
            AND (expires_at IS NULL OR expires_at > ${checkedAt}::timestamptz)`)
    const expected = new Set<string>(access.roles)
    return held.length === expected.size && held.every(({ role }) => expected.has(role))
}
