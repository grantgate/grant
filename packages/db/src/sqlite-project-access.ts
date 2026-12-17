// SPDX-License-Identifier: Apache-2.0

import { sql } from 'drizzle-orm'
import { sqliteRoleInForce } from './sqlite-role-expiry.ts'
import type { ProjectAccessSnapshot } from './store.ts'

/** SQLite and D1 serialize writers, so this check and the insert see the same binding set. */
export const currentProjectAccess = (
    input: { orgId: string; projectId: string },
    projectAccess: ProjectAccessSnapshot,
    checkedAt: Date
) => {
    const expected = [...new Set(projectAccess.roles)]
    const liveBindings = sql`FROM role_binding WHERE org_id = ${input.orgId} AND project_id = ${input.projectId}
        AND subject_type = 'user' AND subject_id = ${projectAccess.userId}
        AND ${sqliteRoleInForce(sql`expires_at`, sql`${checkedAt.toISOString()}`)}`
    const member = sql`EXISTS (SELECT 1 FROM auth_member WHERE organization_id = ${input.orgId}
        AND user_id = ${projectAccess.userId} AND role = ${projectAccess.orgRole})`
    if (!expected.length) return sql`${member} AND NOT EXISTS (SELECT 1 ${liveBindings})`
    return sql`${member} AND (SELECT count(*) ${liveBindings}) = ${expected.length}
        AND NOT EXISTS (SELECT 1 ${liveBindings} AND role NOT IN (${sql.join(
            expected.map((role) => sql`${role}`),
            sql`, `
        )}))`
}
