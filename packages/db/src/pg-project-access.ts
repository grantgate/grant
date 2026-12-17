// SPDX-License-Identifier: Apache-2.0

import { type SQL, sql } from 'drizzle-orm'
import { isUuid } from './config-store.ts'
import { pgRoleExpiryMillis, pgRoleInForce } from './pg-role-expiry.ts'
import type { Tx } from './pg-store.ts'
import { roleBinding } from './schema/pg.ts'
import type { ProjectAccessSnapshot } from './store.ts'

/** Lock the account before membership, as approval writers do. Compare exact policy evidence. */
export async function lockMatchingProjectMember(
    tx: Tx,
    orgId: string,
    access: ProjectAccessSnapshot
): Promise<'matching' | 'changed' | 'busy'> {
    if (!isUuid(access.userId)) return 'changed'
    try {
        return await tx.transaction(async (lock) => {
            const previous = await lock.execute<{ timeout: string }>(sql`
                SELECT current_setting('lock_timeout') AS timeout`)
            const timeout = previous.rows[0]?.timeout ?? '0'
            // Avoid waiting on row or planner locks while holding the project lock.
            await lock.execute(sql`SET LOCAL lock_timeout = '1ms'`)
            const account = await lock.execute<{ verified_email: string | null }>(sql`
                SELECT CASE WHEN email_verified THEN email ELSE NULL END AS verified_email
                FROM auth_user WHERE id = ${access.userId}::uuid FOR SHARE NOWAIT`)
            const matchingAccount = account.rows[0] && account.rows[0].verified_email === access.verifiedEmail
            const membership = matchingAccount
                ? await lock.execute<{ role: string }>(sql`
                SELECT role FROM auth_member WHERE organization_id = ${orgId}::uuid
                AND user_id = ${access.userId}::uuid FOR SHARE NOWAIT`)
                : undefined
            await lock.execute(sql`SELECT set_config('lock_timeout', ${timeout}, true)`)
            return matchingAccount && membership?.rows[0]?.role === access.orgRole ? 'matching' : 'changed'
        })
    } catch (error) {
        if (error instanceof Error && (error.cause as { code?: string } | undefined)?.code === '55P03')
            return 'busy'
        throw error
    }
}

/** Match the same current membership and account evidence after a guarded write. */
export const pgProjectMemberCurrent = (orgId: string, access: ProjectAccessSnapshot) => sql`EXISTS (
    SELECT 1 FROM auth_member AS member JOIN auth_user AS account ON account.id = member.user_id
    WHERE member.organization_id = ${orgId}::uuid AND member.user_id = ${access.userId}::uuid
        AND member.role = ${access.orgRole}
        AND (CASE WHEN account.email_verified THEN account.email ELSE NULL END)
            IS NOT DISTINCT FROM ${access.verifiedEmail})`

/** Call in READ COMMITTED, after taking the project row lock shared with project role writers. */
export async function readProjectRoleCheck(
    tx: Tx,
    scope: { orgId: string; projectId: string },
    access: ProjectAccessSnapshot
) {
    const bindings = await tx
        .select({
            role: roleBinding.role,
            expiresAt: pgRoleExpiryMillis(roleBinding.expiresAt)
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

/** Guarded admission holds the project row. Compare expiries against the full-precision DB sample. */
export function pgProjectRolesCurrent(
    scope: { orgId: string; projectId: string },
    access: ProjectAccessSnapshot,
    instant: SQL,
    qualifyingRoles?: ProjectAccessSnapshot['roles'] | null
) {
    if (qualifyingRoles === null) return sql`true`
    const expected = [...new Set(access.roles)]
    const live = sql`FROM role_binding WHERE org_id = ${scope.orgId}::uuid AND project_id = ${scope.projectId}::uuid
        AND subject_type = 'user' AND subject_id = ${access.userId}
        AND ${pgRoleInForce(sql`expires_at`, instant)}`
    if (qualifyingRoles !== undefined)
        return sql`EXISTS (SELECT 1 ${live} AND role IN (${sql.join(
            qualifyingRoles.map((role) => sql`${role}`),
            sql`, `
        )}))`
    if (!expected.length) return sql`NOT EXISTS (SELECT 1 ${live})`
    return sql`(SELECT count(*) ${live}) = ${expected.length}
        AND NOT EXISTS (SELECT 1 ${live} AND role NOT IN (${sql.join(
            expected.map((role) => sql`${role}`),
            sql`, `
        )}))`
}
