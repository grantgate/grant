// SPDX-License-Identifier: Apache-2.0

import type { OrgScope } from '@grantgate/core'
import { sql } from 'drizzle-orm'
import { sqliteApprovalEligibilityMatches } from './run-approval-eligibility.ts'
import { sqliteApprovalHistoryMatches } from './run-approval-history.ts'
import { sqliteApprovalSessionCurrent } from './run-approval-session.ts'
import { isSqliteBusy, sqliteCode } from './run-callback-result.ts'
import {
    decisionColumns,
    type EvaluatedApproval,
    type EvaluatedRejection,
    type PreparedDecision,
    prepareRunApproval,
    prepareRunRejection,
    RunDecisionBusyError,
    runDecisionFailure
} from './run-decision.ts'
import type { SqliteDriver } from './sqlite-store.ts'

/**
 * Commit an evaluated vote, without enqueuing jobs. Not an authorization API: a trusted caller
 * must verify the selected revision documents, evaluate eligibility and enforce policy/step-up
 * before assembling the input. The mutation checks the evaluated facts again as one DB write.
 */
async function commit(driver: SqliteDriver, prepared: PreparedDecision | undefined): Promise<boolean> {
    if (!prepared) return false
    const {
        voteId,
        runId,
        projectId,
        runVersion,
        requesterActorId,
        actionId,
        environmentId,
        approvalsRequired,
        deadline,
        admittedRevisionId,
        admittedHash,
        admittedDocument,
        policyRevisionId,
        policyHash,
        policyDocument,
        releaseId,
        releaseRevision,
        releaseRowVersion,
        stepUpAt,
        comment,
        boundSession,
        history,
        eligibility,
        sent,
        decision,
        payload
    } = prepared
    const { orgId, approverId } = history
    const instant = sql`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
    const changedAt = sql`MAX(${instant}, created_at, updated_at)`
    const columns = decisionColumns(decision, changedAt)
    // Carry the winning statement's clock sample to the vote insert, separately from run timestamps.
    const token = `${crypto.randomUUID()}:`
    const won = sql`id = ${runId} AND substr(op_token, 1, ${token.length}) = ${token}`
    try {
        const [claimed] = await driver.atomic([
            (db) =>
                db.run(sql`
                UPDATE run SET ${columns.run} updated_at = ${changedAt},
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
                SELECT ${voteId}, org_id, 'run', id, 'standard', ${decision}, ${approverId}, ${comment}, 'web',
                       ${stepUpAt}, substr(op_token, ${token.length + 1})
                FROM run WHERE ${won}`),
            (db) =>
                db.run(sql`
                INSERT INTO run_event (org_id, run_id, type, from_status, to_status, payload, actor, created_at)
                SELECT org_id, id, ${columns.event}, ${payload}, ${`user:${approverId}`}, updated_at
                FROM run WHERE ${won}`)
        ])
        return claimed === 1
    } catch (error) {
        const code = sqliteCode(error)
        if (isSqliteBusy(code)) throw new RunDecisionBusyError(sent)
        // Driver errors can include the bound config documents, eligibility and vote comment.
        throw runDecisionFailure(sent, code)
    }
}

export async function commitSqliteRunRejection(
    driver: SqliteDriver,
    scope: OrgScope,
    input: EvaluatedRejection
): Promise<boolean> {
    return commit(driver, prepareRunRejection(scope, input))
}

export async function commitSqliteRunApproval(
    driver: SqliteDriver,
    scope: OrgScope,
    input: EvaluatedApproval
): Promise<boolean> {
    return commit(driver, prepareRunApproval(scope, input))
}
