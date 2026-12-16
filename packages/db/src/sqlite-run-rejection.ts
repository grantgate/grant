// SPDX-License-Identifier: Apache-2.0

import { MAX_RUN_APPROVALS } from '@grantgate/config-model'
import type { OrgScope } from '@grantgate/core'
import { sql } from 'drizzle-orm'
import { isUuid } from './config-store.ts'
import {
    approvalEligibilityParameters,
    type ObservedApprover,
    sqliteApprovalEligibilityMatches
} from './run-approval-eligibility.ts'
import { approvalHistoryParameters, sqliteApprovalHistoryMatches } from './run-approval-history.ts'
import {
    approvalSessionParameters,
    type RunApprovalSession,
    sqliteApprovalSessionCurrent
} from './run-approval-session.ts'
import type { SqliteDriver } from './sqlite-store.ts'

/** Internal commit input, assembled only after server-side eligibility and policy evaluation. */
export interface EvaluatedRejection {
    voteId: string
    runId: string
    projectId: string
    runVersion: number
    requesterActorId: string
    actionId: string
    environmentId: string | null
    approvalsRequired: number
    expiresAt: Date
    approvedBy: readonly string[]
    observed: readonly ObservedApprover[]
    session: RunApprovalSession
    /** The verified admitted revision and the published policy used to evaluate the decision. */
    admittedRevisionId: string
    admittedHash: string
    admittedDocument: string
    policyRevisionId: string
    policyHash: string
    policyDocument: string
    releaseId: string
    releaseRevision: number
    releaseRowVersion: number
    /** An exclusive freshness bound from auth, or null when no step-up was required. */
    stepUpUntil: number | null
    comment: string | null
}

/**
 * Commit an evaluated veto, without enqueuing jobs. Not an authorization API: a trusted caller
 * must verify the selected revision documents, evaluate eligibility and enforce policy/step-up
 * before assembling the input. The mutation checks the evaluated facts again as one DB write.
 */
export async function commitSqliteRunRejection(
    driver: SqliteDriver,
    scope: OrgScope,
    input: EvaluatedRejection
): Promise<boolean> {
    const {
        voteId,
        runId,
        projectId,
        runVersion,
        requesterActorId,
        actionId,
        environmentId,
        approvalsRequired,
        expiresAt,
        approvedBy,
        observed,
        session,
        admittedRevisionId,
        admittedHash,
        admittedDocument,
        policyRevisionId,
        policyHash,
        policyDocument,
        releaseId,
        releaseRevision,
        releaseRowVersion,
        stepUpUntil,
        comment
    } = input
    if (
        !Number.isSafeInteger(session.validUntil) ||
        (stepUpUntil !== null && !Number.isSafeInteger(stepUpUntil))
    )
        return false
    const boundSession = approvalSessionParameters(scope, {
        ...session,
        validUntil: stepUpUntil === null ? session.validUntil : Math.min(session.validUntil, stepUpUntil)
    })
    if (!boundSession) return false
    const history = approvalHistoryParameters(boundSession, runId, boundSession.userId, approvedBy)
    if (
        !history ||
        !Array.isArray(observed) ||
        !observed.some((candidate) => candidate?.userId === history.approverId && candidate.membership)
    )
        return false
    const eligibility = approvalEligibilityParameters(history, projectId, observed)
    const uuid = (id: string) => typeof id === 'string' && isUuid(id)
    const digest = (hash: string) => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)
    const positive = (value: number) => Number.isSafeInteger(value) && value > 0
    if (
        !eligibility ||
        ![voteId, admittedRevisionId, policyRevisionId, releaseId].every(uuid) ||
        voteId !== voteId.toLowerCase() ||
        !digest(admittedHash) ||
        !digest(policyHash) ||
        typeof admittedDocument !== 'string' ||
        typeof policyDocument !== 'string' ||
        typeof requesterActorId !== 'string' ||
        typeof actionId !== 'string' ||
        (environmentId !== null && typeof environmentId !== 'string') ||
        (comment !== null &&
            (typeof comment !== 'string' ||
                !comment.trim() ||
                comment.length > 2000 ||
                comment.includes('\u0000') ||
                /[\uD800-\uDFFF]/u.test(comment))) ||
        ![runVersion, releaseRevision, releaseRowVersion].every(positive)
    )
        return false

    if (!positive(approvalsRequired) || approvalsRequired > MAX_RUN_APPROVALS) return false
    let deadline: string
    try {
        deadline = Date.prototype.toISOString.call(expiresAt)
    } catch {
        return false
    }
    if (deadline.length !== 24 || deadline < '0001-') return false
    const { orgId, approverId } = history
    const instant = sql`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
    const finished = sql`MAX(${instant}, created_at, updated_at)`
    // Carry the winning statement's clock sample to the vote insert, separately from run timestamps.
    const token = `${crypto.randomUUID()}:`
    const won = sql`id = ${runId} AND substr(op_token, 1, ${token.length}) = ${token}`
    const [claimed] = await driver.atomic([
        (db) =>
            db.run(sql`
            UPDATE run SET status = 'rejected', finished_at = ${finished}, updated_at = ${finished},
                           version = version + 1, op_token = ${token} || ${instant}
            WHERE id = ${runId} AND org_id = ${orgId} AND project_id = ${projectId}
                AND status = 'awaiting_approval' AND version = ${runVersion}
                AND actor_id = ${requesterActorId} AND action_id = ${actionId} AND environment_id IS ${environmentId}
                AND config_revision_id = ${admittedRevisionId}
                AND release_id = ${releaseId} AND release_revision = ${releaseRevision}
                AND typeof(approvals_required) = 'integer' AND approvals_required = ${approvalsRequired}
                AND expires_at = ${deadline} AND expires_at > ${instant}
                AND created_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+0 seconds') AND created_at <= ${instant}
                AND updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0 seconds')
                AND EXISTS (SELECT 1 FROM project WHERE id = ${projectId} AND org_id = ${orgId}
                    AND archived_at IS NULL AND published_revision_id = ${policyRevisionId})
                AND EXISTS (SELECT 1 FROM config_revision WHERE id = ${admittedRevisionId}
                    AND org_id = ${orgId} AND project_id = ${projectId}
                    AND status IN ('published', 'superseded') AND document_hash = ${admittedHash}
                    AND document = ${admittedDocument})
                AND EXISTS (SELECT 1 FROM config_revision WHERE id = ${policyRevisionId}
                    AND org_id = ${orgId} AND project_id = ${projectId}
                    AND status = 'published' AND document_hash = ${policyHash} AND document = ${policyDocument})
                AND EXISTS (SELECT 1 FROM release WHERE id = ${releaseId} AND org_id = ${orgId}
                    AND project_id = ${projectId} AND revision = ${releaseRevision}
                    AND row_version = ${releaseRowVersion})
                AND NOT EXISTS (SELECT 1 FROM approval WHERE subject_type = 'run' AND subject_id = ${runId}
                    AND org_id = ${orgId} AND kind = 'standard' AND decision = 'rejected')
                AND ${sqliteApprovalSessionCurrent(boundSession)}
                AND ${sqliteApprovalHistoryMatches(history)}
                AND ${sqliteApprovalEligibilityMatches(eligibility)}`),
        (db) =>
            db.run(sql`
            INSERT INTO approval (id, org_id, subject_type, subject_id, kind, decision, approver_id,
                                  comment, source, step_up_at, created_at)
            SELECT ${voteId}, org_id, 'run', id, 'standard', 'rejected', ${approverId}, ${comment}, 'web',
                   ${stepUpUntil === null ? null : boundSession.created}, substr(op_token, ${token.length + 1})
            FROM run WHERE ${won}`),
        (db) =>
            db.run(sql`
            INSERT INTO run_event (org_id, run_id, type, from_status, to_status, payload, actor, created_at)
            SELECT org_id, id, 'status_changed', 'awaiting_approval', 'rejected',
                   ${JSON.stringify({ decision: 'rejected', approvalId: voteId })}, ${`user:${approverId}`}, finished_at
            FROM run WHERE ${won}`)
    ])
    return claimed === 1
}
