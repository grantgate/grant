// SPDX-License-Identifier: Apache-2.0

import { MAX_RUN_APPROVALS, RERUN_POLICIES, type RerunPolicy } from '@grantgate/config-model'
import type { OrgScope } from '@grantgate/core'
import { type SQL, sql } from 'drizzle-orm'
import { isUuid } from './config-store.ts'
import { approvalEligibilityParameters, type ObservedApprover } from './run-approval-eligibility.ts'
import { approvalHistoryParameters } from './run-approval-history.ts'
import { approvalSessionParameters, type RunApprovalSession } from './run-approval-session.ts'
import { lockHoldingList } from './schema/shared.ts'
import { isTimeWindow, type RunAdmission } from './store.ts'

/** Internal commit input, assembled only after server-side eligibility and policy evaluation. */
export interface EvaluatedVote {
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

export type EvaluatedRejection = EvaluatedVote

export interface EvaluatedApproval extends EvaluatedVote {
    /** Live approvals including this one, as decideRunApproval returned them. Below approvalsRequired. */
    approvals: number
}

export interface EvaluatedCompletion extends EvaluatedVote {
    /** Live approvals including this one, as decideRunApproval returned them. At least approvalsRequired. */
    approvals: number
    /** validFrom and validUntil from calendarAt: the database clock must be inside when the run is queued. */
    timeWindow: NonNullable<RunAdmission['timeWindow']>
    /** The action's rerun policy in the policy revision. */
    rerun: RerunPolicy
    /** From the caller's IdGenerator. The store derives everything else about the dispatch job. */
    dispatchJobId: string
}

/** `stale`: the evidence no longer matches. `rerun`: it does, but the rerun rule now refuses the run. */
export type RunCompletion = 'recorded' | 'stale' | 'rerun'

/** What the person sent, as messages name it. */
type Sent = 'approval' | 'rejection'

/** The write lost to contention and is known to have rolled back completely. */
export class RunDecisionBusyError extends Error {
    readonly code = 'run.busy'

    constructor(sent: Sent) {
        super(`Nothing was recorded because the database is busy. Send the ${sent} again.`)
    }
}

/** For any other failure. The driver error can quote bound values, so only its code is passed on. */
export const runDecisionFailure = (sent: Sent, code?: string) =>
    new Error(
        `Could not commit the run ${sent}${code ? ` (${code})` : ''}. ` +
            'Read the current run before retrying.'
    )

export interface RunDecisionStore {
    /** Internal revision evidence; never include this in a decision response. */
    getRunDecisionRevision(
        scope: OrgScope & { projectId: string },
        revisionId: string
    ): Promise<{ document: string; documentHash: string } | undefined>
    /**
     * A trusted caller must verify the documents and evaluate policy before committing a veto.
     *
     * True: the rejection is recorded. False: the evidence does not match what is stored, or could never be
     * stored (such as a malformed id); nothing was written, so read and evaluate again. An error with
     * `code: 'run.busy'` lost to contention and rolled back completely: send the same input again, with a
     * limit on retries. Any other error names at most the SQLSTATE or SQLite code, and the outcome may be
     * unknown: read the run before retrying. D1 errors carry no code, so D1 contention is one of these.
     */
    commitRunRejection(scope: OrgScope, input: EvaluatedRejection): Promise<boolean>
    /**
     * A trusted caller must evaluate as for a veto. Records an approval that is short of the quorum: the run
     * stays awaiting_approval and its version moves, so anything else evaluated from the old state is
     * refused. Answers as commitRunRejection does. Also throws, having written nothing, when `approvals`
     * reaches approvalsRequired: this method never records the vote that completes the quorum.
     */
    commitRunApproval(scope: OrgScope, input: EvaluatedApproval): Promise<boolean>
    /**
     * A trusted caller must evaluate as for a veto. Records the vote that completes the quorum and, in the
     * same write, queues the run with one `run.dispatch` job that is due at once.
     *
     * 'recorded': done. 'stale': nothing was written, as when the others answer false, also while the
     * database clock is outside `timeWindow`; read and evaluate again. PostgreSQL checks the window again
     * after the inserts; SQLite/D1 check it only at the run's UPDATE, in one serialized write. 'rerun':
     * nothing was written because the rerun rule now refuses the run, and all the other evidence matched.
     * Errors as commitRunRejection; a dispatch job that cannot be inserted is one of them. Also throws,
     * having written nothing, when `approvals` is below approvalsRequired, or `timeWindow` or `rerun` is
     * malformed.
     */
    completeRunApproval(scope: OrgScope, input: EvaluatedCompletion): Promise<RunCompletion>
}

/** What a vote does to its run: columns the UPDATE also sets, and run_event's type, from and to status. */
type Effect = (at: SQL) => { run: SQL; event: SQL }

const closeAsRejected: Effect = (at) => ({
    run: sql`status = 'rejected', finished_at = ${at},`,
    event: sql`'status_changed', 'awaiting_approval', 'rejected'`
})
const keepWaiting: Effect = () => ({ run: sql``, event: sql`'approval', NULL, NULL` })
// Approved runs have no undo delay: they are due as soon as they are queued.
const queue: Effect = (at) => ({
    run: sql`status = 'queued', queued_at = ${at}, dispatch_at = ${at},`,
    event: sql`'status_changed', 'awaiting_approval', 'queued'`
})

/** Validate and capture the decision evidence before the adapter starts or waits for a write. */
function prepareVote(scope: OrgScope, input: EvaluatedVote, acceptsText?: (value: string) => boolean) {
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
        !session ||
        !Number.isSafeInteger(session.validUntil) ||
        (stepUpUntil !== null && !Number.isSafeInteger(stepUpUntil))
    )
        return undefined
    const boundSession = approvalSessionParameters(scope, {
        ...session,
        validUntil: stepUpUntil === null ? session.validUntil : Math.min(session.validUntil, stepUpUntil)
    })
    if (!boundSession) return undefined
    const history = approvalHistoryParameters(boundSession, runId, boundSession.userId, approvedBy)
    if (
        !history ||
        !Array.isArray(observed) ||
        !observed.some((candidate) => candidate?.userId === history.approverId && candidate.membership)
    )
        return undefined
    const eligibility = approvalEligibilityParameters(history, projectId, observed, acceptsText)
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
        return undefined

    if (!positive(approvalsRequired) || approvalsRequired > MAX_RUN_APPROVALS) return undefined
    let deadline: string
    try {
        deadline = Date.prototype.toISOString.call(expiresAt)
    } catch {
        return undefined
    }
    if (deadline.length !== 24 || deadline < '0001-') return undefined
    return Object.freeze({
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
        stepUpAt: stepUpUntil === null ? null : boundSession.created,
        comment,
        boundSession,
        history,
        eligibility
    })
}

export function prepareRunRejection(
    scope: OrgScope,
    input: EvaluatedRejection,
    acceptsText?: (value: string) => boolean
) {
    const vote = prepareVote(scope, input, acceptsText)
    if (!vote) return undefined
    const payload = JSON.stringify({ decision: 'rejected', approvalId: vote.voteId })
    return Object.freeze({
        ...vote,
        sent: 'rejection' as const,
        decision: 'rejected' as const,
        effect: closeAsRejected,
        completion: undefined,
        payload
    })
}

const approvalPayload = (approvalId: string, approvals: number, required: number) =>
    JSON.stringify({ decision: 'approved', approvalId, approvals, required })

export function prepareRunApproval(
    scope: OrgScope,
    input: EvaluatedApproval,
    acceptsText?: (value: string) => boolean
) {
    const { approvals } = input
    const vote = prepareVote(scope, input, acceptsText)
    if (!vote || !Number.isSafeInteger(approvals) || approvals < 1) return undefined
    const { voteId, approvalsRequired: required, history } = vote
    // Not stale evidence: reading again would give the caller the same quorum-completing vote.
    if (approvals >= required)
        throw new Error(
            'Nothing was recorded: this approval would complete the quorum, which commitRunApproval cannot ' +
                'record. Call it only while approvals is below approvalsRequired.'
        )
    // approvedBy may also name voters who are no longer eligible, so it only bounds the count.
    if (approvals > history.approvedBy.length + 1) return undefined
    return Object.freeze({
        ...vote,
        sent: 'approval' as const,
        decision: 'approved' as const,
        effect: keepWaiting,
        completion: undefined,
        payload: approvalPayload(voteId, approvals, required)
    })
}

export function prepareRunCompletion(
    scope: OrgScope,
    input: EvaluatedCompletion,
    acceptsText?: (value: string) => boolean
) {
    const { approvals, rerun, dispatchJobId, timeWindow } = input
    const window = timeWindow && { from: timeWindow.from, until: timeWindow.until }
    // Not stale evidence either: reading again would not repair these.
    if (!window || !isTimeWindow(window))
        throw new Error(
            'Nothing was recorded: completeRunApproval needs a time window of integer epoch milliseconds, ' +
                'from before until. Pass validFrom and validUntil from calendarAt.'
        )
    if (!RERUN_POLICIES.includes(rerun))
        throw new Error(
            `Nothing was recorded: completeRunApproval needs the action's rerun policy, one of ` +
                `${RERUN_POLICIES.join(', ')}.`
        )
    const vote = prepareVote(scope, input, acceptsText)
    if (!vote || !Number.isSafeInteger(approvals) || approvals < 1) return undefined
    const { voteId, approvalsRequired: required, history } = vote
    if (approvals < required)
        throw new Error(
            'Nothing was recorded: this approval is short of the quorum, which completeRunApproval cannot ' +
                'record. Call it only when approvals reaches approvalsRequired.'
        )
    if (approvals > history.approvedBy.length + 1) return undefined
    if (
        typeof dispatchJobId !== 'string' ||
        !isUuid(dispatchJobId) ||
        dispatchJobId !== dispatchJobId.toLowerCase()
    )
        return undefined
    return Object.freeze({
        ...vote,
        sent: 'approval' as const,
        decision: 'approved' as const,
        effect: queue,
        completion: Object.freeze({ window, rerun, dispatchJobId }),
        payload: approvalPayload(voteId, approvals, required)
    })
}

export type PreparedDecision = NonNullable<
    | ReturnType<typeof prepareRunRejection>
    | ReturnType<typeof prepareRunApproval>
    | ReturnType<typeof prepareRunCompletion>
>

/**
 * Admission's rerun rule, for a waiting run that is about to be queued. `self` is its id, and `sameTarget`
 * matches the runs of its release revision, action and environment. A success counts however late it came.
 * Under after_failure the run must still pass what admission checked, that the latest run before it neither
 * succeeded nor holds a lock, and no run admitted after it may have either.
 */
export function rerunStillAllows(rerun: RerunPolicy, self: SQL, sameTarget: SQL): SQL {
    if (rerun === 'always') return sql`TRUE`
    if (rerun === 'never_after_success')
        return sql`NOT EXISTS (SELECT 1 FROM run WHERE ${sameTarget} AND id <> ${self} AND status = 'succeeded')`
    const number = sql`(SELECT number FROM run WHERE id = ${self})`
    const taken = sql`(status = 'succeeded' OR status IN (${lockHoldingList}))`
    return sql`(NOT EXISTS (SELECT 1 FROM run WHERE ${sameTarget} AND number > ${number} AND ${taken})
        AND COALESCE((SELECT NOT ${taken} FROM run WHERE ${sameTarget} AND number < ${number}
                      ORDER BY number DESC LIMIT 1), TRUE))`
}
