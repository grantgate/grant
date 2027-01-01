// SPDX-License-Identifier: Apache-2.0

import {
    CANCELLABLE_RUN_STATUSES,
    type CancelReason,
    MAX_RUN_APPROVALS,
    type ProjectRole,
    RERUN_POLICIES,
    type RerunPolicy,
    type RunStatus
} from '@grantgate/config-model'
import { CANCELLED_UNCONFIRMED, type OrgScope } from '@grantgate/core'
import { said } from '@grantgate/words'
import { type SQL, sql } from 'drizzle-orm'
import { isUuid } from './config-store.ts'
import { approvalEligibilityParameters, type ObservedApprover } from './run-approval-eligibility.ts'
import { approvalHistoryParameters } from './run-approval-history.ts'
import { approvalSessionParameters, type RunApprovalSession } from './run-approval-session.ts'
import { projectAccessEvidence } from './run-replay-expiry.ts'
import { lockHoldingList } from './schema/shared.ts'
import { isTimeWindow, type ProjectAccessSnapshot, type RunAdmission, runJobKey } from './store.ts'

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

/** Internal commit input, assembled only after the server found that this person may cancel the run. */
export interface EvaluatedCancellation {
    runId: string
    projectId: string
    runVersion: number
    /** The status read, one of CANCELLABLE_RUN_STATUSES. */
    status: RunStatus
    requesterActorId: string
    session: RunApprovalSession
    access: ProjectAccessSnapshot
    /** Project roles one of which must still be held, or null when membership is enough. */
    qualifyingRoles: readonly ProjectRole[] | null
    comment: string | null
    /**
     * The person said they checked the target and that the run may still be working: cancel a run that is
     * marked as possibly sent, which without this is never cancelled.
     */
    mayStillBeRunning?: boolean
}

/** `stale`: the evidence no longer matches. `rerun`: it does, but the rerun rule now refuses the run. */
export type RunCompletion = 'recorded' | 'stale' | 'rerun'

/** What the person sent, as messages name it. */
type Sent = 'approval' | 'rejection' | 'cancellation' | 'checklist tick' | 'result'

/** The write lost to contention and is known to have rolled back completely. */
export class RunDecisionBusyError extends Error {
    readonly code = 'run.busy'

    constructor(sent: Sent) {
        super(`Nothing was recorded because the database is busy. Send the ${sent} again.`)
    }
}

/**
 * Nothing can be recorded for this person, however often it is read: their account id is not stored as Grant
 * writes ids, as imported data may not be. Ids are matched as stored and never folded, so this is not stale
 * evidence, which reading again would mend. Thrown before anything is written.
 */
export class RunIdUnusableError extends Error {
    readonly code = 'run.unusable_id'

    constructor() {
        super('Nothing was recorded: the account id is not stored the way Grant writes ids.')
    }
}

/** Whether an account can ever start or decide a run: its id is a lowercase UUID, as Grant writes ids. */
export const usableAccountId = (userId: string) => isUuid(userId) && userId === userId.toLowerCase()

export function refuseUnusableId(userId: unknown) {
    if (typeof userId === 'string' && !usableAccountId(userId)) {
        throw new RunIdUnusableError()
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
     * stored (such as a malformed run or session id); nothing was written, so read and evaluate again. A
     * RunIdUnusableError says that the account id is one Grant cannot use, so reading again would not help:
     * nothing was written. An error with `code: 'run.busy'` lost to contention and rolled back completely:
     * send the same input again, with a limit on retries. Any other error names at most the SQLSTATE or
     * SQLite code, and the outcome may be unknown: read the run before retrying. D1 errors carry no code, so
     * D1 contention is one of these.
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
    /**
     * A trusted caller must first find that the person asked for the run or may cancel another's. One write:
     * the run is cancelled with its event, and its pending dispatch job is dead. False: the run, the session
     * or the access no longer match, or a dispatch has claimed the run. With `mayStillBeRunning` it is the
     * other way round about the claim: the run must be marked as possibly sent. That write clears the mark,
     * records `cancelled_unconfirmed` as its result and keeps the run token for a late report. The caller
     * judges that the send itself is over. Errors as commitRunRejection.
     */
    commitRunCancellation(scope: OrgScope, input: EvaluatedCancellation): Promise<boolean>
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

/**
 * A person's words as the routes take them: at most 2,000 characters, counted as they count them, so that an
 * emoji is one though it is two UTF-16 units. A store that counted otherwise would refuse, as stale evidence,
 * what reading again never repairs.
 */
export const storableComment = (comment: unknown) =>
    comment === null ||
    (typeof comment === 'string' &&
        !!comment.trim() &&
        // No text of 2,000 characters is longer: a huge one is not walked through.
        comment.length <= 4000 &&
        Array.from(comment).length <= 2000 &&
        !comment.includes('\u0000') &&
        !/[\uD800-\uDFFF]/u.test(comment))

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
    refuseUnusableId(session?.userId)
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
        !storableComment(comment) ||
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

/** Why the dispatch job of a cancelled run is dead (JobFailure). */
const CANCELLED_JOB_ERROR = JSON.stringify({
    code: 'run_cancelled',
    message: 'The run was cancelled before it was sent.',
    retryable: false
})

const CANCELLED_UNSURE_JOB_ERROR = JSON.stringify({
    code: 'run_cancelled',
    message: 'The run was cancelled. Whether it had been sent was not known.',
    retryable: false
})

const cancelledUnsure = {
    unconfirmed: true,
    result: JSON.stringify({
        error: {
            code: CANCELLED_UNCONFIRMED,
            ...said('failure.cancelled_unconfirmed', {
                message:
                    'Cancelled while Grant did not know whether the provider had started it. It may still be working there.'
            })
        }
    })
}

/** Validate and capture what a cancellation was judged from, before the adapter waits for a write. */
export function prepareRunCancellation(scope: OrgScope, input: EvaluatedCancellation) {
    const { runId, projectId, runVersion, status, requesterActorId, comment } = input
    refuseUnusableId(input.session?.userId)
    const session = input.session && approvalSessionParameters(scope, input.session)
    const held = session && projectAccessEvidence(session.userId, input.access, input.qualifyingRoles)
    if (
        !session ||
        !held ||
        !Number.isSafeInteger(runVersion) ||
        runVersion < 1 ||
        !(CANCELLABLE_RUN_STATUSES as readonly RunStatus[]).includes(status) ||
        ![runId, projectId].every((id) => typeof id === 'string' && isUuid(id)) ||
        // The actor and the job's dedupe key are made from these ids as stored: canonical, as in a vote.
        runId !== runId.toLowerCase() ||
        typeof requesterActorId !== 'string' ||
        !storableComment(comment)
    )
        return undefined
    const actor = `user:${session.userId}`
    const cancelReason: CancelReason = requesterActorId === actor ? 'requester' : 'admin'
    return Object.freeze({
        ...held,
        orgId: session.orgId,
        runId,
        projectId,
        runVersion,
        status,
        requesterActorId,
        session,
        actor,
        jobKey: runJobKey(runId, 'dispatch'),
        ...(input.mayStillBeRunning === true ? cancelledUnsure : { unconfirmed: false, result: null }),
        jobError: input.mayStillBeRunning === true ? CANCELLED_UNSURE_JOB_ERROR : CANCELLED_JOB_ERROR,
        payload: JSON.stringify({
            cancelReason,
            ...(input.mayStillBeRunning === true && { confirmedMayStillBeRunning: true }),
            ...(comment !== null && { comment })
        })
    })
}

/**
 * A run that says something of its target. One that ended without ever being sent to a provider says nothing
 * of it and is passed over. The dispatch claim stores the run token's hash before it calls the provider.
 * Core's dispatch.ts clears it when a claim is released or ends with nothing sent; a request the provider
 * itself refused keeps it. A workflow's report keeps it too, and records a start.
 */
export const counts = sql`NOT (status IN ('rejected', 'expired', 'cancelled', 'dispatch_failed')
    AND callback_token_hash IS NULL AND started_at IS NULL)`

/** Under after_failure: whether the latest of `runs` that says something leaves room for another. */
export const lastRunAllows = (runs: SQL) => sql`
    COALESCE((SELECT status <> 'succeeded' AND status NOT IN (${lockHoldingList}) FROM run
              WHERE ${runs} AND ${counts}
              ORDER BY number DESC LIMIT 1), TRUE)`

/**
 * The run for which admission refuses another of `sameTarget`, for the refusal to name: under
 * never_after_success its newest success, under after_failure the run lastRunAllows judges by. No row where
 * that run no longer refuses one, or where `guard` does not hold: what allows a caller to read it. Not for
 * `always`, which refuses none.
 */
export const rerunBlocker = (
    rerun: Exclude<RerunPolicy, 'always'>,
    sameTarget: SQL,
    guard: SQL = sql`TRUE`
) => sql`
    SELECT id, number, status, lock_key AS "lockKey", actor_id AS "actorId", version FROM run
    WHERE id = (SELECT id FROM run
                WHERE ${sameTarget} AND ${rerun === 'never_after_success' ? sql`status = 'succeeded'` : counts}
                ORDER BY number DESC LIMIT 1)
      AND (status = 'succeeded' OR status IN (${lockHoldingList}))
      AND (${guard})`

/**
 * Admission's rerun rule, for a waiting run that is about to be queued. `self` is its id, and `sameTarget`
 * matches the runs of its release revision, action and environment. A success counts however late it came.
 * Under after_failure the run must still pass what admission checked, by lastRunAllows of the runs before it,
 * and no run admitted after it may have succeeded or hold a lock.
 */
export function rerunStillAllows(rerun: RerunPolicy, self: SQL, sameTarget: SQL): SQL {
    if (rerun === 'always') return sql`TRUE`
    if (rerun === 'never_after_success')
        return sql`NOT EXISTS (SELECT 1 FROM run WHERE ${sameTarget} AND id <> ${self} AND status = 'succeeded')`
    const number = sql`(SELECT number FROM run WHERE id = ${self})`
    const taken = sql`(status = 'succeeded' OR status IN (${lockHoldingList}))`
    return sql`(NOT EXISTS (SELECT 1 FROM run WHERE ${sameTarget} AND number > ${number} AND ${taken})
        AND ${lastRunAllows(sql`${sameTarget} AND number < ${number}`)})`
}
