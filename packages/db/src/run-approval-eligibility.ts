// SPDX-License-Identifier: Apache-2.0

import { PROJECT_ROLES, type ProjectRole } from '@grantgate/config-model'
import { type SQL, sql } from 'drizzle-orm'
import { isUuid } from './config-store.ts'
import type { HistoryParameters } from './run-approval-history.ts'
import { sqliteRoleInForce } from './sqlite-role-expiry.ts'

/** Eligibility inputs from a consistent read, before applying the selected action's policy. */
export interface ObservedApprover {
    readonly userId: string
    readonly membership: {
        readonly orgRole: string
        readonly verifiedEmail: string | null
        readonly projectRoles: readonly ProjectRole[]
    } | null
}

/** Use the stored IDs of the voter and every historical voter whose eligibility was evaluated. */
export function approvalEligibilityParameters(
    history: HistoryParameters,
    projectId: string,
    observed: readonly ObservedApprover[],
    acceptsText: (value: string) => boolean = () => true
) {
    if (typeof projectId !== 'string' || !isUuid(projectId) || !Array.isArray(observed)) return undefined
    const { orgId, runId, approverId, approvedBy } = history
    const pending = new Set([approverId, ...approvedBy])
    const users = [...pending]
    const members: { userId: string; orgRole: string; verifiedEmail: string | null }[] = []
    const roles: { userId: string; role: ProjectRole }[] = []
    for (const candidate of observed as readonly ObservedApprover[]) {
        if (!candidate || !pending.delete(candidate.userId)) return undefined
        const { userId, membership } = candidate
        if (membership === null) continue
        if (
            !membership ||
            typeof membership.orgRole !== 'string' ||
            !acceptsText(membership.orgRole) ||
            (membership.verifiedEmail !== null &&
                (typeof membership.verifiedEmail !== 'string' || !acceptsText(membership.verifiedEmail))) ||
            !Array.isArray(membership.projectRoles) ||
            !membership.projectRoles.every((role) => PROJECT_ROLES.includes(role))
        )
            return undefined
        const { orgRole, verifiedEmail, projectRoles } = membership
        members.push({ userId, orgRole, verifiedEmail })
        for (const role of new Set(projectRoles)) roles.push({ userId, role })
    }
    if (pending.size) return undefined
    return Object.freeze({
        orgId,
        projectId,
        runId,
        users: JSON.stringify(users),
        members: JSON.stringify(members),
        roles: JSON.stringify(roles)
    })
}

type EligibilityParameters = NonNullable<ReturnType<typeof approvalEligibilityParameters>>

const sameSet = (actual: SQL, expected: SQL) => sql`NOT EXISTS (
    SELECT 1 FROM (${actual} EXCEPT ${expected}) AS extra
    UNION ALL SELECT 1 FROM (${expected} EXCEPT ${actual}) AS missing
)`

const eligibilityMatches = ({
    org,
    project,
    runId,
    users,
    expectedMembers,
    expectedRoles,
    userKey,
    verified,
    timeQuery,
    live
}: {
    org: SQL
    project: SQL
    runId: SQL
    users: SQL
    expectedMembers: SQL
    expectedRoles: SQL
    userKey: SQL
    verified: SQL
    timeQuery: SQL
    live: SQL
}) => sql`(
    WITH sampled(instant) AS (${timeQuery}), users(id) AS (${users}), actual_members(id, role, email) AS (
        SELECT ${userKey}, member.role, CASE WHEN ${verified} THEN account.email ELSE NULL END
        FROM users INNER JOIN auth_member AS member ON ${userKey} = users.id
        INNER JOIN auth_user AS account ON account.id = member.user_id
        WHERE member.organization_id = ${org}
    ), actual_roles(id, role) AS (
        SELECT actual_members.id, binding.role
        FROM actual_members INNER JOIN role_binding AS binding ON binding.subject_id = actual_members.id
        CROSS JOIN sampled
        WHERE binding.org_id = ${org} AND binding.project_id = ${project}
            AND binding.subject_type = 'user' AND (${live})
    ), expected_members(id, role, email) AS (${expectedMembers}), expected_roles(id, role) AS (${expectedRoles})
    SELECT EXISTS (
        SELECT 1 FROM run AS subject INNER JOIN project AS owner
            ON owner.id = subject.project_id AND owner.org_id = subject.org_id
        WHERE subject.id = ${runId} AND subject.project_id = ${project} AND subject.org_id = ${org}
    )
        AND ${sameSet(sql`SELECT id, role, email FROM actual_members`, sql`SELECT id, role, email FROM expected_members`)}
        AND ${sameSet(sql`SELECT id, role FROM actual_roles`, sql`SELECT id, role FROM expected_roles`)}
)`

/** Compare stored inputs at mutation time, not just the previously computed eligibility result. */
export const sqliteApprovalEligibilityMatches = (snapshot: EligibilityParameters) =>
    eligibilityMatches({
        org: sql`${snapshot.orgId}`,
        project: sql`${snapshot.projectId}`,
        runId: sql`${snapshot.runId}`,
        users: sql`SELECT value FROM json_each(${snapshot.users})`,
        expectedMembers: sql`SELECT json_extract(value, '$.userId'), json_extract(value, '$.orgRole'),
        json_extract(value, '$.verifiedEmail') FROM json_each(${snapshot.members})`,
        expectedRoles: sql`SELECT json_extract(value, '$.userId'), json_extract(value, '$.role') FROM json_each(${snapshot.roles})`,
        userKey: sql`member.user_id`,
        verified: sql`account.email_verified = 1`,
        timeQuery: sql`SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
        live: sqliteRoleInForce(sql`binding.expires_at`, sql`sampled.instant`)
    })

/**
 * This predicate does not acquire locks. The writer must hold the project and run rows and stabilize
 * every account and membership it evaluates, including absent rows, in READ COMMITTED. Row locks
 * alone cannot stabilize an absent account. Use a single lock order or bounded acquisition with
 * rollback and retry; recheck after the last write.
 */
export const pgApprovalEligibilityMatches = (
    snapshot: EligibilityParameters,
    instant = sql`clock_timestamp()`
) =>
    eligibilityMatches({
        org: sql`${snapshot.orgId}::uuid`,
        project: sql`${snapshot.projectId}::uuid`,
        runId: sql`${snapshot.runId}::uuid`,
        users: sql`SELECT value FROM jsonb_array_elements_text(${snapshot.users}::jsonb)`,
        expectedMembers: sql`SELECT value->>'userId', value->>'orgRole', value->>'verifiedEmail'
        FROM jsonb_array_elements(${snapshot.members}::jsonb)`,
        expectedRoles: sql`SELECT value->>'userId', value->>'role' FROM jsonb_array_elements(${snapshot.roles}::jsonb)`,
        userKey: sql`member.user_id::text`,
        verified: sql`account.email_verified`,
        timeQuery: sql`SELECT ${instant} OFFSET 0`,
        live: sql`binding.expires_at IS NULL OR (binding.expires_at > sampled.instant
            AND binding.expires_at <= timestamptz '275760-09-13 00:00:00+00')`
    })
