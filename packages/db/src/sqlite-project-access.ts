// SPDX-License-Identifier: Apache-2.0

import { type SQL, sql } from 'drizzle-orm'
import { sqliteRoleInForce } from './sqlite-role-expiry.ts'
import type { ProjectAccessSnapshot } from './store.ts'

/** SQLite and D1 serialize writers, so this check and the insert see the same binding set. */
export const currentProjectAccess = (
    input: { orgId: string; projectId: string },
    projectAccess: ProjectAccessSnapshot,
    checkedAt: Date | SQL,
    qualifyingRoles?: ProjectAccessSnapshot['roles'] | null
) => {
    const { verifiedEmail } = projectAccess
    if (verifiedEmail !== null && typeof verifiedEmail !== 'string') return sql`false`
    const expected = [...new Set(projectAccess.roles)]
    const liveBindings = sql`FROM role_binding WHERE org_id = ${input.orgId} AND project_id = ${input.projectId}
        AND subject_type = 'user' AND subject_id = ${projectAccess.userId}
        AND ${sqliteRoleInForce(sql`expires_at`, checkedAt instanceof Date ? sql`${checkedAt.toISOString()}` : checkedAt)}`
    const member = sql`EXISTS (SELECT 1 FROM auth_member AS member
        INNER JOIN auth_user AS account ON account.id = member.user_id
        WHERE member.organization_id = ${input.orgId}
            AND member.user_id = ${projectAccess.userId} AND member.role = ${projectAccess.orgRole}
            AND (CASE WHEN account.email_verified = 1 THEN account.email ELSE NULL END)
                IS ${verifiedEmail})`
    if (qualifyingRoles === null) return member
    if (qualifyingRoles !== undefined)
        return sql`${member} AND EXISTS (SELECT 1 ${liveBindings} AND role IN (${sql.join(
            qualifyingRoles.map((role) => sql`${role}`),
            sql`, `
        )}))`
    if (!expected.length) return sql`${member} AND NOT EXISTS (SELECT 1 ${liveBindings})`
    return sql`${member} AND (SELECT count(*) ${liveBindings}) = ${expected.length}
        AND NOT EXISTS (SELECT 1 ${liveBindings} AND role NOT IN (${sql.join(
            expected.map((role) => sql`${role}`),
            sql`, `
        )}))`
}
