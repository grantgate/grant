// SPDX-License-Identifier: Apache-2.0

import type { OrgScope } from '@grantgate/core'
import { type SQL, sql } from 'drizzle-orm'
import { sqliteApprovalEligibilityMatches } from './run-approval-eligibility.ts'
import { sqliteApprovalHistoryMatches } from './run-approval-history.ts'
import { sqliteApprovalSessionCurrent } from './run-approval-session.ts'
import { isSqliteBusy, sqliteCode } from './run-callback-result.ts'
import {
    type EvaluatedApproval,
    type EvaluatedCancellation,
    type EvaluatedCompletion,
    type EvaluatedRejection,
    type PreparedDecision,
    prepareRunApproval,
    prepareRunCancellation,
    prepareRunCompletion,
    prepareRunRejection,
    type RunCompletion,
    RunDecisionBusyError,
    rerunStillAllows,
    runDecisionFailure
} from './run-decision.ts'
import { currentProjectAccess } from './sqlite-project-access.ts'
import { expiryTime, sameRunTarget, withinTimeWindow } from './sqlite-run-guards.ts'
import type { SqliteDriver, Statement } from './sqlite-store.ts'
import { runJobKey } from './store.ts'

/** The job admission queues (apps/server run-start), here due at the queued run's dispatch time. */
const dispatchJob = (jobId: string, runId: string, won: SQL) => sql`
    INSERT INTO job (id, org_id, type, payload, status, priority, run_at, max_attempts, dedupe_key,
                     created_at, updated_at)
    SELECT ${jobId}, org_id, 'run.dispatch', json_object('runId', id), 'pending', 10, dispatch_at, 5,
           ${runJobKey(runId, 'dispatch')}, dispatch_at, dispatch_at
    FROM run WHERE ${won}`

const instant = sql`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
const changedAt = sql`MAX(${instant}, created_at, updated_at)`

/** An ignored insert raises nothing: fail the whole group unless it wrote the winner's row. */
export const inserted = (insert: SQL, won: SQL): Statement[] => [
    (db) => db.run(insert),
    (db) =>
        db.run(sql`
            SELECT CASE WHEN changes() <> (SELECT count(*) FROM run WHERE ${won})
            THEN json('run decision row was not recorded') END`)
]

export function writeFailure(error: unknown, sent: Parameters<typeof runDecisionFailure>[0]) {
    const code = sqliteCode(error)
    // Driver errors can include the bound config documents, eligibility and comment.
    return isSqliteBusy(code) ? new RunDecisionBusyError(sent) : runDecisionFailure(sent, code)
}

/**
 * Commit an evaluated vote; only the completing one enqueues a job. Not an authorization API: a trusted
 * caller must verify the selected revision documents, evaluate eligibility and enforce policy/step-up
 * before assembling the input. The mutation checks the evaluated facts again as one DB write.
 */
async function commit(driver: SqliteDriver, prepared: PreparedDecision | undefined): Promise<RunCompletion> {
    if (!prepared) return 'stale'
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
        effect,
        completion,
        payload
    } = prepared
    const { orgId, approverId } = history
    const change = effect(changedAt)
    // A rejection is taken in an archived project too: a run and its lock can always be ended.
    const open = decision === 'rejected' ? sql`` : sql`archived_at IS NULL AND`
    // Carry the winning statement's clock sample to the vote insert, separately from run timestamps.
    const token = `${crypto.randomUUID()}:`
    const won = sql`id = ${runId} AND substr(op_token, 1, ${token.length}) = ${token}`
    // Everything the caller evaluated, as it is stored now.
    const evidence = sql`id = ${runId} AND org_id = ${orgId} AND project_id = ${projectId}
                    AND status = 'awaiting_approval' AND version = ${runVersion}
                    AND actor_id = ${requesterActorId} AND action_id = ${actionId} AND environment_id IS ${environmentId}
                    AND config_revision_id = ${admittedRevisionId}
                    AND release_id = ${releaseId} AND release_revision = ${releaseRevision}
                    AND typeof(approvals_required) = 'integer' AND approvals_required = ${approvalsRequired}
                    AND expires_at = ${deadline} AND expires_at > ${instant}
                    AND created_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+0 seconds') AND created_at <= ${instant}
                    AND updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0 seconds')
                    AND EXISTS (SELECT 1 FROM project WHERE id = ${projectId} AND org_id = ${orgId}
                        AND ${open} published_revision_id = ${policyRevisionId})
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
                    AND ${sqliteApprovalEligibilityMatches(eligibility)}
                    AND ${completion ? withinTimeWindow(completion.window) : sql`TRUE`}`
    const rerun = completion
        ? rerunStillAllows(
              completion.rerun,
              sql`${runId}`,
              sameRunTarget({ orgId, projectId, releaseId, actionId, environmentId }, { releaseRevision })
          )
        : sql`TRUE`
    const statements: Statement[] = [
        (db) =>
            db.run(sql`
                UPDATE run SET ${change.run} updated_at = ${changedAt},
                               version = version + 1, op_token = ${token} || ${instant}
                WHERE ${evidence} AND ${rerun}`),
        ...inserted(
            sql`
                INSERT INTO approval (id, org_id, subject_type, subject_id, kind, decision, approver_id,
                                      comment, source, step_up_at, created_at)
                SELECT ${voteId}, org_id, 'run', id, 'standard', ${decision}, ${approverId}, ${comment}, 'web',
                       ${stepUpAt}, substr(op_token, ${token.length + 1})
                FROM run WHERE ${won}`,
            won
        ),
        ...inserted(
            sql`
                INSERT INTO run_event (org_id, run_id, type, from_status, to_status, payload, actor, created_at)
                SELECT org_id, id, ${change.event}, ${payload}, ${`user:${approverId}`}, updated_at
                FROM run WHERE ${won}`,
            won
        ),
        ...(completion ? inserted(dispatchJob(completion.dispatchJobId, runId, won), won) : [])
    ]
    try {
        if (!completion) {
            const [claimed] = await driver.atomic(statements)
            return claimed === 1 ? 'recorded' : 'stale'
        }
        // Read in the same atomic group as the write, so why nothing was written is not guessed from a
        // later state. A refused write changed nothing: the same evidence is read as it was.
        return (await driver.atomicResult(
            statements,
            sql`SELECT CASE WHEN EXISTS (SELECT 1 FROM run WHERE ${won}) THEN 'recorded'
                WHEN EXISTS (SELECT 1 FROM run WHERE ${evidence} AND NOT (${rerun})) THEN 'rerun'
                ELSE 'stale' END AS changed`
        )) as RunCompletion
    } catch (error) {
        throw writeFailure(error, sent)
    }
}

/** One UPDATE decides: a dispatch claim marks the run `dispatch_uncertain` before anything is sent. */
export async function commitSqliteRunCancellation(
    driver: SqliteDriver,
    scope: OrgScope,
    input: EvaluatedCancellation
): Promise<boolean> {
    const prepared = prepareRunCancellation(scope, input)
    if (!prepared) return false
    const { orgId, runId, projectId, runVersion, status, requesterActorId } = prepared
    const { session, access, qualifyingRoles, actor, jobKey, payload, unconfirmed, result, jobError } =
        prepared
    const settled = unconfirmed
        ? sql`, dispatch_uncertain = 0, next_reconcile_at = NULL, result = ${result}`
        : sql``
    const token = crypto.randomUUID()
    const won = sql`id = ${runId} AND op_token = ${token}`
    // Unlike a vote, this must also free the lock of a run with imported times.
    const finished = expiryTime(instant)
    try {
        const [cancelled] = await driver.atomic([
            (db) =>
                db.run(sql`
                    UPDATE run SET status = 'cancelled', finished_at = ${finished}, updated_at = ${finished},
                                   version = version + 1, op_token = ${token}${settled}
                    WHERE id = ${runId} AND org_id = ${orgId} AND project_id = ${projectId}
                        AND status = ${status} AND version = ${runVersion}
                        AND dispatch_uncertain = ${unconfirmed ? 1 : 0}
                        AND actor_id = ${requesterActorId}
                        AND EXISTS (SELECT 1 FROM project WHERE id = ${projectId} AND org_id = ${orgId})
                        AND ${sqliteApprovalSessionCurrent(session)}
                        AND ${currentProjectAccess({ orgId, projectId }, access, instant, qualifyingRoles)}`),
            ...inserted(
                sql`INSERT INTO run_event (org_id, run_id, type, from_status, to_status, payload, actor, created_at)
                    SELECT org_id, id, 'status_changed', ${status}, 'cancelled', ${payload}, ${actor}, updated_at
                    FROM run WHERE ${won}`,
                won
            ),
            (db) =>
                db.run(sql`
                    UPDATE job SET status = 'dead', finished_at = run.finished_at, updated_at = run.finished_at,
                                   last_error = ${jobError}
                    FROM run WHERE run.id = ${runId} AND run.op_token = ${token}
                        AND job.dedupe_key = ${jobKey} AND job.status = 'pending'`)
        ])
        return cancelled === 1
    } catch (error) {
        throw writeFailure(error, 'cancellation')
    }
}

export async function commitSqliteRunRejection(
    driver: SqliteDriver,
    scope: OrgScope,
    input: EvaluatedRejection
): Promise<boolean> {
    return (await commit(driver, prepareRunRejection(scope, input))) === 'recorded'
}

export async function commitSqliteRunApproval(
    driver: SqliteDriver,
    scope: OrgScope,
    input: EvaluatedApproval
): Promise<boolean> {
    return (await commit(driver, prepareRunApproval(scope, input))) === 'recorded'
}

export async function completeSqliteRunApproval(
    driver: SqliteDriver,
    scope: OrgScope,
    input: EvaluatedCompletion
): Promise<RunCompletion> {
    return commit(driver, prepareRunCompletion(scope, input))
}
