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
export async function readProjectRoleCheck(
    tx: Tx,
    scope: { orgId: string; projectId: string },
    access: ProjectAccessSnapshot
) {
    const bindings = await tx
        .select({
            role: roleBinding.role,
            // Floor in timestamp space before converting, then preserve any fractional millisecond.
            expiresAt: sql<number | null>`CASE
                WHEN ${roleBinding.expiresAt} = 'infinity'::timestamptz THEN 'Infinity'::float8
                WHEN ${roleBinding.expiresAt} = '-infinity'::timestamptz THEN '-Infinity'::float8
                ELSE round(extract(epoch FROM date_trunc('milliseconds', ${roleBinding.expiresAt})) * 1000)
                    + CASE WHEN ${roleBinding.expiresAt} > date_trunc('milliseconds', ${roleBinding.expiresAt})
                        THEN 1 ELSE 0 END
                END::float8`
        })
        .from(roleBinding)
        .where(sql`org_id = ${scope.orgId}::uuid AND project_id = ${scope.projectId}::uuid
            AND subject_type = 'user' AND subject_id = ${access.userId}`)
    const expected = new Set<string>(access.roles)
    return (at: Date) => {
        const now = at.getTime()
        if (!Number.isFinite(now)) return false
        const held = bindings.filter(({ expiresAt }) => expiresAt === null || expiresAt > now)
        return held.length === expected.size && held.every(({ role }) => expected.has(role))
    }
}
