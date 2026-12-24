// SPDX-License-Identifier: Apache-2.0

import { sql } from 'drizzle-orm'
import { isUuid } from './config-store.ts'
import { limitWriteWaits } from './pg-callback-result.ts'
import { clockMillis, lockProjectRuns, type PgDb, sameRunTarget, type Tx, windowAt } from './pg-store.ts'
import { pgApprovalEligibilityMatches } from './run-approval-eligibility.ts'
import { pgApprovalHistoryMatches } from './run-approval-history.ts'
import { lockPgApprovalSession, pgApprovalSessionCurrent } from './run-approval-session.ts'
import { isPgWriteBusy, sqlState } from './run-callback-result.ts'
import {
    type PreparedDecision,
    prepareRunApproval,
    prepareRunCompletion,
    prepareRunRejection,
    type RunCompletion,
    RunDecisionBusyError,
    type RunDecisionStore,
    rerunStillAllows,
    runDecisionFailure
} from './run-decision.ts'

const acceptsPgText = (value: string) => !value.includes('\u0000') && !/[\uD800-\uDFFF]/u.test(value)
const stale = new Error('Run decision evidence changed')
const rerunRefused = new Error('Run rerun rule refused the completing approval')

/** The job admission queues (apps/server run-start), here due at the queued run's dispatch time. */
const insertDispatchJob = (tx: Tx, jobId: string, runId: string) =>
    tx.execute<never>(sql`
        INSERT INTO job (id, org_id, type, payload, status, priority, run_at, max_attempts, dedupe_key,
                         created_at, updated_at)
        SELECT ${jobId}::uuid, org_id, 'run.dispatch', jsonb_build_object('runId', id), 'pending', 10,
               dispatch_at, 5, 'run:' || id::text || ':dispatch', dispatch_at, dispatch_at
        FROM run WHERE id = ${runId}::uuid`)

async function lockHistoricalVoters(tx: Tx, ids: readonly string[]) {
    if (!ids.length) return
    const users = sql`(SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`
    const lockUsers = () =>
        tx.execute<{ id: string }>(sql`
        SELECT id FROM auth_user WHERE id IN ${users} ORDER BY id FOR UPDATE NOWAIT`)
    if ((await lockUsers()).rows.length !== ids.length) {
        // A missing user cannot be row-locked. Stabilize absence only on this uncommon path;
        // re-read after the table lock in case an account appeared between statements. NOWAIT
        // means unrelated account writes can require a retry rather than queueing behind them.
        await tx.execute(sql`LOCK TABLE auth_user IN SHARE MODE NOWAIT`)
        await lockUsers()
    }
    // User locks block new memberships via FK. Lock existing memberships in all organizations:
    // changing only organization_id can move one into this scope without taking the user FK lock.
    await tx.execute(sql`SELECT id FROM auth_member WHERE user_id IN ${users} ORDER BY id FOR SHARE NOWAIT`)
}

/** One evaluated vote and what it changes, in one transaction. */
async function commit(db: PgDb, evidence: PreparedDecision | undefined): Promise<RunCompletion> {
    if (!evidence) return 'stale'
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
    } = evidence
    const { orgId, approverId } = history
    // Validate native column limits before binding trusted but potentially stale evidence.
    if (runVersion >= 2_147_483_647 || Math.max(releaseRevision, releaseRowVersion) > 2_147_483_647)
        return 'stale'
    if (
        [requesterActorId, actionId, environmentId, admittedDocument, policyDocument].some(
            (value) => value !== null && !acceptsPgText(value)
        )
    )
        return 'stale'
    try {
        return await db.transaction(
            async (tx) => {
                // Release and admission writers take the run lock first, so wait briefly for it.
                // Nothing is locked yet: no writer can be waiting for this one, so no deadlock.
                await limitWriteWaits(tx)
                await lockProjectRuns(tx, projectId.toLowerCase())
                // Config and role writers lock the project before touching their rows. With the run
                // lock held, do not queue behind them or any other writer.
                await tx.execute(sql`SET LOCAL lock_timeout = '1ms'`)
                const owner = await tx.execute<{ id: string }>(sql`
                        SELECT id FROM project WHERE id = ${projectId}::uuid AND org_id = ${orgId}::uuid
                            AND archived_at IS NULL AND published_revision_id = ${policyRevisionId}::uuid
                        FOR SHARE NOWAIT`)
                if (!owner.rows.length) return 'stale'
                const target = await tx.execute<{ id: string }>(sql`
                        SELECT id FROM run WHERE id = ${runId}::uuid AND org_id = ${orgId}::uuid
                            AND project_id = ${projectId}::uuid AND status = 'awaiting_approval'
                            AND version = ${runVersion} AND actor_id = ${requesterActorId}
                            AND action_id = ${actionId} AND environment_id IS NOT DISTINCT FROM ${environmentId}::text
                            AND config_revision_id = ${admittedRevisionId}::uuid
                            AND release_id = ${releaseId}::uuid AND release_revision = ${releaseRevision}
                            AND approvals_required = ${approvalsRequired} AND expires_at = ${deadline}::timestamptz
                        FOR UPDATE NOWAIT`)
                if (!target.rows.length) return 'stale'
                const revisions = await tx.execute<{ current: boolean }>(sql`
                        SELECT EXISTS (SELECT 1 FROM config_revision WHERE id = ${admittedRevisionId}::uuid
                            AND org_id = ${orgId}::uuid AND project_id = ${projectId}::uuid
                            AND status IN ('published', 'superseded') AND document_hash = ${admittedHash}
                            AND document::text COLLATE "C" = ${admittedDocument} FOR SHARE NOWAIT)
                        AND EXISTS (SELECT 1 FROM config_revision WHERE id = ${policyRevisionId}::uuid
                            AND org_id = ${orgId}::uuid AND project_id = ${projectId}::uuid
                            AND status = 'published' AND document_hash = ${policyHash}
                            AND document::text COLLATE "C" = ${policyDocument} FOR SHARE NOWAIT) AS current`)
                if (!revisions.rows[0]?.current) return 'stale'
                const release = await tx.execute<{ id: string }>(sql`
                        SELECT id FROM release WHERE id = ${releaseId}::uuid AND org_id = ${orgId}::uuid
                            AND project_id = ${projectId}::uuid AND revision = ${releaseRevision}
                            AND row_version = ${releaseRowVersion} FOR SHARE NOWAIT`)
                if (!release.rows.length) return 'stale'
                const session = await lockPgApprovalSession(tx, boundSession)
                if (session === 'busy') throw new RunDecisionBusyError(sent)
                if (session !== 'locked') return 'stale'
                await lockHistoricalVoters(tx, history.approvedBy)

                const inWindow = completion
                    ? windowAt(completion.window, clockMillis(sql`decision_clock.instant`))
                    : sql`TRUE`
                const current = sql`decision_clock.instant < ${deadline}::timestamptz
                        AND ${pgApprovalSessionCurrent(boundSession, sql`decision_clock.instant`)}
                        AND ${pgApprovalEligibilityMatches(eligibility, sql`decision_clock.instant`)}
                        AND ${inWindow}`
                const sampled = sql`SELECT clock_timestamp() AS instant OFFSET 0`
                const changedAt = sql`GREATEST(date_trunc('milliseconds', decision_clock.instant), created_at, updated_at)`
                const change = effect(changedAt)
                const update = await tx.execute<{ decision_at: Date }>(sql`
                        UPDATE run SET ${change.run} updated_at = ${changedAt}, version = version + 1
                        FROM (${sampled}) AS decision_clock
                        WHERE id = ${runId}::uuid AND created_at <= decision_clock.instant
                            AND created_at >= timestamptz '0001-01-01 00:00:00+00'
                            AND updated_at >= timestamptz '0001-01-01 00:00:00+00'
                            AND updated_at < timestamptz '10000-01-01 00:00:00+00'
                            AND NOT EXISTS (SELECT 1 FROM approval WHERE subject_type = 'run'
                                AND subject_id = ${runId}::uuid AND org_id = ${orgId}::uuid
                                AND kind = 'standard' AND decision = 'rejected')
                            AND ${pgApprovalHistoryMatches(history)} AND ${current}
                        RETURNING date_trunc('milliseconds', decision_clock.instant) AS decision_at`)
                const accepted = update.rows[0]
                if (!accepted) return 'stale'
                if (completion) {
                    // The project run lock keeps a success from committing meanwhile. Asked only now, when
                    // all the other evidence has matched.
                    const target = { orgId, projectId, releaseId, actionId, environmentId }
                    const rerun = await tx.execute<{ allowed: boolean }>(sql`
                        SELECT ${rerunStillAllows(
                            completion.rerun,
                            sql`${runId}::uuid`,
                            sameRunTarget(target, { releaseRevision })
                        )} AS allowed`)
                    if (rerun.rows[0]?.allowed !== true) throw rerunRefused
                }
                const vote = await tx.execute<never>(sql`
                        INSERT INTO approval (id, org_id, subject_type, subject_id, kind, decision, approver_id,
                            comment, source, step_up_at, created_at)
                        VALUES (${voteId}::uuid, ${orgId}::uuid, 'run', ${runId}::uuid, 'standard', ${decision},
                            ${approverId}::uuid, ${comment}, 'web', ${stepUpAt}::timestamptz,
                            ${accepted.decision_at}::timestamptz)`)
                const event = await tx.execute<never>(sql`
                        INSERT INTO run_event (org_id, run_id, type, from_status, to_status, payload, actor, created_at)
                        SELECT org_id, id, ${change.event}, ${payload}::jsonb, ${`user:${approverId}`},
                            updated_at FROM run WHERE id = ${runId}::uuid`)
                if (vote.rowCount !== 1 || event.rowCount !== 1) throw runDecisionFailure(sent)
                if (completion) {
                    const job = await insertDispatchJob(tx, completion.dispatchJobId, runId)
                    if (job.rowCount !== 1) throw runDecisionFailure(sent)
                }
                // A role, the session, the run deadline or the time window can lapse while the inserts execute.
                const checked = await tx.execute<{ current: boolean }>(sql`
                        SELECT ${current} AS current FROM (${sampled}) AS decision_clock`)
                if (checked.rows[0]?.current !== true) throw stale
                return 'recorded'
            },
            { isolationLevel: 'read committed' }
        )
    } catch (error) {
        if (error === stale) return 'stale'
        if (error === rerunRefused) return 'rerun'
        if (error instanceof RunDecisionBusyError || isPgWriteBusy(error))
            throw new RunDecisionBusyError(sent)
        // Driver errors can include the bound config documents, eligibility and vote comment.
        const state = sqlState(error)
        throw runDecisionFailure(sent, state && `SQLSTATE ${state}`)
    }
}

export function createPgRunDecisionStore(db: PgDb): RunDecisionStore {
    return {
        async getRunDecisionRevision({ orgId, projectId }, revisionId) {
            if (![orgId, projectId, revisionId].every(isUuid)) return undefined
            const result = await db.execute<{ document: string; documentHash: string }>(sql`
                SELECT revision.document::text AS document, revision.document_hash AS "documentHash"
                FROM config_revision AS revision INNER JOIN project AS owner
                    ON owner.id = revision.project_id AND owner.org_id = revision.org_id
                WHERE revision.id = ${revisionId}::uuid AND revision.org_id = ${orgId}::uuid
                    AND revision.project_id = ${projectId}::uuid AND revision.document_hash <> ''
                    AND revision.status IN ('published', 'superseded')`)
            return result.rows[0]
        },
        commitRunRejection: async (scope, input) =>
            (await commit(db, prepareRunRejection(scope, input, acceptsPgText))) === 'recorded',
        commitRunApproval: async (scope, input) =>
            (await commit(db, prepareRunApproval(scope, input, acceptsPgText))) === 'recorded',
        completeRunApproval: async (scope, input) =>
            commit(db, prepareRunCompletion(scope, input, acceptsPgText))
    }
}
