// SPDX-License-Identifier: Apache-2.0

import type { OrgScope } from '@grantgate/core'
import { sql } from 'drizzle-orm'
import { isUuid } from './config-store.ts'
import type { Tx } from './pg-store.ts'

/** Server-observed session evidence, never fields taken from a vote request. */
export interface RunWriteSession {
    readonly sessionId: string
    readonly userId: string
    readonly createdAt: Date
    /** Exclusive bound on the observed session lifetime, including step-up freshness when required. */
    readonly validUntil: number
}

/** Approval decisions use the same session evidence as guarded admission. */
export type RunApprovalSession = RunWriteSession

/** Copy the evidence into immutable scalar parameters before a write can wait. */
export function approvalSessionParameters(scope: OrgScope, evidence: RunWriteSession) {
    const { orgId } = scope
    const { sessionId, userId, createdAt, validUntil } = evidence
    if (
        ![orgId, sessionId, userId].every((id) => typeof id === 'string' && isUuid(id)) ||
        !Number.isSafeInteger(validUntil)
    )
        return undefined
    let created: string
    let until: string
    try {
        created = Date.prototype.toISOString.call(createdAt)
        until = new Date(validUntil).toISOString()
    } catch {
        return undefined
    }
    if (created < '0001-' || created.length !== 24 || until.length !== 24 || created >= until)
        return undefined
    return Object.freeze({ orgId, sessionId, userId, created, until })
}

export type SessionParameters = NonNullable<ReturnType<typeof approvalSessionParameters>>

// While the active organization is still a membership it wins. Otherwise only a sole membership can win.
// Compare stored keys without case folding on SQLite/D1.
const workingScope = (org: ReturnType<typeof sql>, active: ReturnType<typeof sql>) => sql`
    EXISTS (SELECT 1 FROM auth_member AS target
        WHERE target.user_id = auth_session.user_id AND target.organization_id = ${org})
    AND (${active} = ${org} OR NOT EXISTS (
        SELECT 1 FROM auth_member AS other
        WHERE other.user_id = auth_session.user_id AND other.organization_id <> ${org}
    ))`

// Auth writes millisecond timestamps. Refuse an imported higher-precision identity rather than
// rounding two different stored creation times to the same evidence.
const matchingPgSession = ({ sessionId, userId, created }: SessionParameters) => sql`
    id = ${sessionId}::uuid AND user_id = ${userId}::uuid
    AND created_at = ${created}::timestamptz`

const missingSession = new Error('Approval session no longer matches the observed session')

/** Lock before reading approval eligibility or recording the vote. */
export async function lockPgApprovalSession(
    tx: Tx,
    evidence: SessionParameters
): Promise<'locked' | 'missing' | 'busy'> {
    try {
        return await tx.transaction(async (lock) => {
            const previous = await lock.execute<{ timeout: string; isolation: string }>(sql`
                SELECT current_setting('lock_timeout') AS timeout,
                       current_setting('transaction_isolation') AS isolation`)
            if (previous.rows[0]?.isolation !== 'read committed') {
                throw new Error('Approval session checks require a PostgreSQL READ COMMITTED transaction')
            }
            const timeout = previous.rows[0].timeout
            // NOWAIT covers row locks, not locks acquired by the planner on indexes.
            await lock.execute(sql`SET LOCAL lock_timeout = '1ms'`)
            await lock.execute(sql`LOCK TABLE auth_user, auth_session, auth_member IN ROW SHARE MODE NOWAIT`)
            const { userId } = evidence
            // The auth_member foreign key takes KEY SHARE on the user when adding a membership.
            // Lock the user first to prevent inserts; lock existing memberships against edits and deletion.
            const user = await lock.execute<{ id: string }>(sql`
                SELECT id FROM auth_user WHERE id = ${userId}::uuid FOR UPDATE NOWAIT`)
            if (!user.rows.length) throw missingSession
            const session = await lock.execute<{ id: string }>(sql`
                SELECT id FROM auth_session WHERE ${matchingPgSession(evidence)} FOR SHARE NOWAIT`)
            if (!session.rows.length) throw missingSession
            await lock.execute(sql`
                SELECT id FROM auth_member WHERE user_id = ${userId}::uuid ORDER BY id FOR SHARE NOWAIT`)
            await lock.execute(sql`SELECT set_config('lock_timeout', ${timeout}, true)`)
            return 'locked' as const
        })
    } catch (error) {
        if (error === missingSession) return 'missing'
        if (error instanceof Error && (error.cause as { code?: string } | undefined)?.code === '55P03')
            return 'busy'
        throw error
    }
}

/**
 * Use in the transaction holding the preceding locks. Recheck after the last write.
 * Require synchronized clocks: wait and retry if the DB has not reached the observed creation time.
 */
export const pgApprovalSessionCurrent = (
    evidence: SessionParameters,
    instant = sql`clock_timestamp()`,
    requireStarted = true
) => sql`
    (SELECT EXISTS (
        SELECT 1 FROM auth_session
        WHERE ${matchingPgSession(evidence)}
          AND ${workingScope(sql`${evidence.orgId}::uuid`, sql`auth_session.active_organization_id`)}
          ${requireStarted ? sql`AND created_at <= instant` : sql``} AND expires_at > instant
          AND instant < ${evidence.until}::timestamptz AND isfinite(expires_at)
    ) FROM (SELECT ${instant} AS instant OFFSET 0) AS sampled)`

/**
 * Use inside the guarded mutation. SQLite/D1 serialize writers, so the session and memberships
 * cannot change until the batch finishes. The clock check bounds the mutation, not commit visibility.
 */
export const sqliteApprovalSessionCurrent = (
    { orgId, sessionId, userId, created, until }: SessionParameters,
    instant = sql`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
    requireStarted = true
) => {
    return sql`EXISTS (
        SELECT 1 FROM auth_session
        WHERE id = ${sessionId} AND user_id = ${userId} AND created_at = ${created}
          ${requireStarted ? sql`AND created_at <= ${instant}` : sql``}
          AND ${workingScope(sql`${orgId}`, sql`lower(auth_session.active_organization_id)`)}
          AND expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', expires_at, '+0 seconds')
          AND expires_at > ${instant} AND ${instant} < ${until}
    )`
}
