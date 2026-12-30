// SPDX-License-Identifier: Apache-2.0
// Judge a signed-in person's decision on a run awaiting approval, or wish to cancel a run, from current state
// (09 §13.4, 12 §12.3, §14).

import {
    isFresh,
    isRunApproverEligible,
    permissionsOfOrgRole,
    permissionsOfProjectRoles,
    rolesCancellingOthers,
    sessionValidUntil
} from '@grantgate/auth'
import {
    CANCELLABLE_RUN_STATUSES,
    type Environment,
    needsStepUp,
    type ReleaseStatus,
    type RunStatus,
    resultModeOf
} from '@grantgate/config-model'
import {
    type Clock,
    calendarAt,
    decideRunApproval,
    type IdGenerator,
    IN_FLIGHT_GRACE_MS,
    matchesActionTarget,
    type RunApprovalDecision
} from '@grantgate/core'
import type {
    ConfigStore,
    EvaluatedCancellation,
    EvaluatedCompletion,
    EvaluatedVote,
    GuardedCallbackResultStore,
    ProjectRoleStore,
    ReleaseStore,
    RunDecisionStore,
    RunStore,
    StoredRunDetail
} from '@grantgate/db'
import { said, type Words } from '@grantgate/words'
import { type OrgAccess, stepUpRequired, wordedStepUp } from './org-access.ts'
import type { Problem } from './problem.ts'
import { revisionConfig } from './revision-hash.ts'
import { readRunDispatchSnapshot } from './run-dispatch-snapshot.ts'
import { calendarHold, freezeRefusal, mayCancel, runView, timeWindowOf } from './run-shared.ts'

/** What an evaluation reads. Writing the decision is left to the route. */
export type RunDecisionReads = Pick<ConfigStore, 'getProject' | 'getRevision'> &
    Pick<ProjectRoleStore, 'listApprovalCandidates'> &
    Pick<ReleaseStore, 'getReleaseSummary'> &
    Pick<RunStore, 'getRunAdmission' | 'getRunApprovalDecision' | 'listRunStandardApprovers'> &
    Pick<RunDecisionStore, 'getRunDecisionRevision'> &
    Pick<GuardedCallbackResultStore, 'getRunDetail' | 'databaseTime'>

/** What decideRunApproval returns for a decision to record: where the run goes, and the live approvals. An
 * approval's count includes it; a rejection's covers only the earlier ones. */
type Recorded = Extract<ReturnType<typeof decideRunApproval>, { kind: 'record' }>
type Ready = { kind: 'ready'; evidence: EvaluatedVote }
/** What completeRunApproval takes beside the evidence and a dispatch job id. */
type Completion = Pick<EvaluatedCompletion, 'approvals' | 'timeWindow' | 'rerun'>

export type RunDecisionEvaluation =
    | { kind: 'refused'; problem: Problem }
    /** This person's decision is already stored, so nothing more may be written for them. */
    | { kind: 'decided'; decision: RunApprovalDecision }
    /** The run or the published revision moved during the reads: evaluate again. */
    | { kind: 'moved' }
    /* What a RunDecisionStore write takes, which checks all of it again. */
    /** For commitRunRejection, or for commitRunApproval while the quorum is not reached. */
    | (Ready & { status: Exclude<Recorded['status'], 'queued'>; approvals: number })
    /** This approval reaches the quorum, so only completeRunApproval can take it. */
    | (Ready & { status: 'queued'; completion: Completion })

const refused = (problem: Problem) => ({ kind: 'refused' as const, problem })

/** A refusal that a person reads: what said() made of it, under its status and code. */
const refusedAs = (status: 403 | 404 | 409 | 423, code: string, answer: Sentences): Problem => ({
    status,
    code,
    ...answer
})
type Sentences = { title: string; detail: string; words: Words }

export const runNotFound = refusedAs(
    404,
    'not_found',
    said('not_found.run', { title: 'Run not found', detail: 'Choose a run in your organization.' })
)
/** What a decision refused for want of step-up is called, and what to do once confirmed. */
export const STEP_UP_DECISION = ['This decision', 'send your decision again'] as const
const changedSession = (sent: 'decision' | 'cancellation') =>
    refusedAs(
        409,
        'auth.session_changed',
        said(`auth.session_changed.${sent}`, {
            title: 'The current session changed',
            detail: `Check that you are signed in with the right account and organization, then send your ${sent} again.`
        })
    )
export const sessionChanged = changedSession('decision')
export const cancellationSessionChanged = changedSession('cancellation')

const undecidable = 'so it can no longer be approved or rejected here.'
const startAgain = 'If it is still needed, start a new run.'
/** What someone can do about a run by its status (10 §12). Never invites a second run beside a live one. */
export const nextStep: Record<RunStatus, string> = {
    created: 'It has not reached approval yet. Send your decision again in a moment.',
    awaiting_approval: 'Send your decision again.',
    blocked: `A freeze or lock holds it, and it may still go ahead; ${mayCancel}. If it waits for approval again, send your decision then.`,
    queued: `It was already cleared to go ahead, ${undecidable} If it has not been sent to your provider yet, ${mayCancel}.`,
    running: `It was sent to your provider, ${undecidable} Stop it in your CI or provider if it must not go ahead.`,
    succeeded: 'It has finished, so there is nothing more to do.',
    rejected: startAgain,
    expired: startAgain,
    cancelled: startAgain,
    failed: startAgain,
    dispatch_failed: `Grant could not start it or lost track of it. Check your CI or provider first. ${startAgain}`,
    timed_out: 'It may still be running or have succeeded. Check your CI or provider before starting another.'
}
const mayEndChecklist = 'someone who may work on this checklist, or a project admin, can finish it as failed'
/** A checklist run keeps the words people read while they work: nothing of it was sent to a provider. */
const workedOn = ({ status, executorState }: Pick<StoredRunDetail, 'status' | 'executorState'>) =>
    status === 'running' && executorState?.renderedText !== undefined
const endedByHand =
    'someone who may run its action, or a project admin, can finish it as failed, or it ends at its time limit. Stop it in your CI or provider too if it must not go on.'

/** What the wording of a run that a person finishes is read from. */
type ModeReads = Pick<RunDecisionReads, 'getRunAdmission' | 'getRevision'>

/** Whether a person says how this run went. False where that cannot be read, as only words depend on it. */
async function finishedByHand(store: ModeReads, orgId: string, runId: string): Promise<boolean> {
    const snapshot = await readRunDispatchSnapshot(store, { orgId }, runId).catch(() => undefined)
    return !!snapshot && resultModeOf(snapshot.action) === 'manual'
}

/** The ways a run can stand, as `run.invalid_transition.decide` words what comes next. */
const STEPS = {
    created: 'created',
    awaiting_approval: 'awaiting_approval',
    blocked: 'blocked',
    queued: 'queued',
    running: 'running',
    succeeded: 'succeeded',
    rejected: 'start_again',
    expired: 'start_again',
    cancelled: 'start_again',
    failed: 'start_again',
    dispatch_failed: 'dispatch_failed',
    timed_out: 'timed_out'
} as const satisfies Record<RunStatus, string>

/** `nextStep`, for this run. */
export async function nextStepOf(store: ModeReads, orgId: string, run: StoredRunDetail) {
    if (workedOn(run)) {
        const text = `It is a checklist being worked through, ${undecidable} If it must not go on, ${mayEndChecklist}.`

        return { step: 'checklist' as const, text }
    }
    if (run.status === 'running' && (await finishedByHand(store, orgId, run.id))) {
        const text = `A person finishes this run, ${undecidable} If it must not go on, ${endedByHand}`

        return { step: 'by_hand' as const, text }
    }

    return { step: STEPS[run.status], text: nextStep[run.status] }
}
export const notWaiting = async (store: ModeReads, orgId: string, run: StoredRunDetail): Promise<Problem> => {
    const { step, text } = await nextStepOf(store, orgId, run)

    return {
        ...refusedAs(
            409,
            'run.invalid_transition',
            said('run.invalid_transition.decide', {
                params: { step },
                title: 'Run is not waiting for approval',
                detail: `The run is ${run.status}. ${text}`
            })
        ),
        run: runView(run)
    }
}
const needsPermission: Problem = {
    ...refusedAs(
        403,
        'auth.forbidden',
        said('auth.forbidden.approve', {
            title: 'Needs run.approve',
            detail: 'Ask a project admin for an approver role.'
        })
    ),
    permission: 'run.approve'
}
export const invalidConfig = refusedAs(
    409,
    'run.invalid_config',
    said('run.invalid_config.decision', {
        title: 'Run configuration could not be verified',
        detail: 'Ask a Grant administrator to check the stored run and its configuration revisions.'
    })
)
const projectArchived = refusedAs(
    409,
    'project.archived',
    said('project.archived.decision', {
        title: 'Project archived',
        detail: 'This run cannot be approved while its project is archived. Reject or cancel it, or restore the project.'
    })
)
const revisionChanged = refusedAs(
    409,
    'run.stale_revision',
    said('run.stale_revision.decision', {
        title: 'Release or configuration changed',
        detail: `This run can no longer be decided on. If it still holds the lock, ${mayCancel}. Then start a new run for the current release.`
    })
)

const byDeadline = (deadline: Date) => `before its approval deadline at ${deadline.toISOString()}`
const releaseUnavailable = (status: ReleaseStatus, deadline: Date): Problem => ({
    ...refusedAs(
        409,
        'run.unavailable',
        said('run.unavailable.decision', {
            params: { status, deadlineAt: deadline.toISOString() },
            title: 'Action unavailable',
            detail: `This approval was not recorded, because the action is not available while the release is ${status}. Approve the run again if that changes ${byDeadline(deadline)}, or reject it to release its lock.`
        })
    ),
    reason: 'AVAILABILITY'
})
/** Whether a run may be queued at `now` (12 §14.3, §15): the window that answer holds for, or why not. */
function judgeCalendar(
    environment: Environment | null,
    now: Date,
    timezone: string | undefined,
    deadline: Date
) {
    const calendar = calendarAt(environment, now, timezone)
    if (calendar.kind === 'unavailable') {
        return {
            refusal: refusedAs(
                409,
                'run.policy_unavailable',
                said('run.policy_unavailable.decision', {
                    title: 'Calendar policy could not be evaluated',
                    detail: 'This approval was not recorded. Ask a Grant administrator to check the calendar of the environment.'
                })
            )
        }
    }
    // require_approval asks for an approval, which a reached quorum already has.
    const hold = calendarHold(calendar.state)
    if (!hold) return { timeWindow: timeWindowOf(calendar.state) }

    return { refusal: freezeRefusal(hold, heldDecision(hold, deadline)) }
}

/** What an approval is told that a freeze or closed business hours keep from queuing the run. */
function heldDecision({ title, ends }: NonNullable<ReturnType<typeof calendarHold>>, deadline: Date) {
    const params = { deadlineAt: deadline.toISOString() }
    if (!ends) {
        return said('run.freeze_active.decide_outside_hours', {
            params,
            title,
            detail: `This approval was not recorded. Approve the run again if the business hours of the environment open ${byDeadline(deadline)}, or reject it to release its lock.`
        })
    }
    // A deadline no later than the end leaves no time to approve after it.
    if (deadline <= ends) {
        return said('run.freeze_active.decide_expires_first', {
            title,
            detail: 'This approval was not recorded. The run expires before the freeze ends. Reject it to release its lock now; if it is still needed, start a new run after the freeze ends.'
        })
    }

    return said('run.freeze_active.decide_after', {
        params,
        title,
        detail: `This approval was not recorded. Approve the run again after the freeze ends, ${byDeadline(deadline)}.`
    })
}

/** The run, only while it and its project belong to the organization. */
export async function findRunInOrg(
    store: Pick<RunDecisionReads, 'getRunDetail' | 'getProject'>,
    orgId: string,
    runId: string
) {
    const run = await store.getRunDetail(runId)
    if (run?.orgId !== orgId) return undefined
    const project = await store.getProject(run.projectId)
    return project?.orgId === orgId ? { run, project } : undefined
}

type Member = Awaited<ReturnType<ProjectRoleStore['listApprovalCandidates']>>[number]

/**
 * Everyone's live membership in the project, and whether the person's own lets them approve runs there. The
 * write judges role expiry and the deadline by the database's clock, and compares the roles read here with
 * the ones in force then, so they are read at database time.
 */
export async function readApprovers(
    store: Pick<RunDecisionReads, 'databaseTime' | 'listApprovalCandidates'>,
    orgId: string,
    projectId: string,
    userId: string
): Promise<{ now: Date; members: Map<string, Member>; voter: Member | undefined; permitted: boolean }> {
    const now = await store.databaseTime()
    const candidates = await store.listApprovalCandidates({ orgId }, projectId, now)
    const members = new Map(candidates.map((member) => [member.userId, member]))
    const voter = members.get(userId)
    const permitted =
        !!voter &&
        (permissionsOfOrgRole(voter.orgRole).has('run.approve') ||
            permissionsOfProjectRoles(voter.projectRoles).has('run.approve'))
    return { now, members, voter, permitted }
}

export interface RunDecisionVote {
    decision: RunApprovalDecision
    /** Null, or trimmed and within prepareVote's limits (packages/db/src/run-decision.ts): the store reports
     * an invalid comment as stale evidence, which reading again cannot repair. */
    comment: string | null
}

/** Why nobody decides on a run of their own. */
function ownRun(decision: RunApprovalDecision) {
    const title = 'You cannot decide on your own run'
    if (decision === 'rejected') {
        return said('approval.self_approval.reject', {
            title,
            detail: 'To stop this run, cancel it, or ask another eligible approver to reject it.'
        })
    }

    return said('approval.self_approval.approve', {
        title,
        detail: 'Ask another eligible approver to approve or reject it.'
    })
}

/**
 * Load everything and judge: the person's live access, the run, both revisions, the release, the votes, the
 * calendar for a vote that would queue the run, and step-up. Throws what a store read throws, having written
 * nothing.
 * Tries must be limited. A retry, after `moved` or after the store answered false, must first read OrgAccess
 * again: a session revoked since it was read is still judged `ready` from the old one.
 */
export async function evaluateRunDecision(
    { store, clock, ids }: { store: RunDecisionReads; clock: Clock; ids: IdGenerator },
    { orgId, session }: OrgAccess,
    runId: string,
    { decision, comment }: RunDecisionVote
): Promise<RunDecisionEvaluation> {
    const scope = { orgId }
    const userId = session.user.id
    const found = await findRunInOrg(store, orgId, runId)
    if (!found) return refused(runNotFound)
    const { run, project } = found
    /** A refusal from the policy, release or votes stands only if neither the run nor the pointer moved. */
    const refuseUnlessMoved = async (problem: Problem) => {
        const latest = await findRunInOrg(store, orgId, runId)
        return latest?.run.version === run.version &&
            latest.run.status === run.status &&
            latest.project.publishedRevisionId === project.publishedRevisionId
            ? refused(problem)
            : ({ kind: 'moved' } as const)
    }

    const { now, members, voter, permitted } = await readApprovers(store, orgId, project.id, userId)
    if (!voter) return refused(runNotFound)
    if (!permitted) return refused(needsPermission)

    // Read after the run: a decision stored between the two reads is still seen.
    const prior = await store.getRunApprovalDecision(scope, run.id, userId)
    if (prior) return { kind: 'decided', decision: prior }
    if (run.status !== 'awaiting_approval') return refused(await notWaiting(store, orgId, run))
    // An approval would queue it. Rejecting and cancelling stay, to release its lock.
    if (project.archived && decision === 'approved') return refused(projectArchived)

    const admission = await store.getRunAdmission(scope, run.id)
    if (!admission?.expiresAt) return refuseUnlessMoved(invalidConfig)
    const policyId = project.publishedRevisionId
    if (!policyId) return refuseUnlessMoved(revisionChanged)
    /** A revision of this project, only if it is a valid config matching its hash, with its exact text. */
    const verified = async (revisionId: string) => {
        const stored = await store.getRunDecisionRevision({ orgId, projectId: project.id }, revisionId)
        if (!stored) return undefined
        const config = revisionConfig(stored, () => JSON.parse(stored.document))
        return config && { ...stored, config }
    }
    const admitted = await verified(admission.configRevisionId)
    const policy = policyId === admission.configRevisionId ? admitted : await verified(policyId)
    if (!admitted || !policy) return refuseUnlessMoved(invalidConfig)
    const revisionScope = { orgId, projectId: project.id, exactId: true }
    // A publish since the project was read moved the pointer; one that stayed put names a broken revision.
    if ((await store.getRevision(policyId, revisionScope))?.status !== 'published')
        return refuseUnlessMoved(invalidConfig)

    const action = policy.config.actions.find((item) => item.id === admission.actionId)
    const environment = policy.config.environments.find((item) => item.id === admission.environmentId) ?? null
    if (!action || (admission.environmentId !== null && !environment))
        return refuseUnlessMoved(revisionChanged)
    const release = await store.getReleaseSummary(scope, admission.releaseId)
    if (release?.projectId !== project.id || release.revision !== admission.releaseRevision)
        return refuseUnlessMoved(revisionChanged)

    const approvedBy = await store.listRunStandardApprovers(scope, run.id)
    const observed = [...new Set([userId, ...approvedBy])].map((id) => ({
        userId: id,
        membership: members.get(id) ?? null
    }))
    const mayApprove = (id: string, requester = run.actorId) => {
        const member = members.get(id)
        return !!member && isRunApproverEligible(action, environment, requester, member)
    }
    const outcome = decideRunApproval({
        status: run.status,
        required: admission.approvalsRequired,
        expiresAt: admission.expiresAt,
        now,
        approverId: userId,
        decision,
        eligible: new Set(observed.map((item) => item.userId).filter((id) => mayApprove(id))),
        standardApprovedBy: approvedBy
    })
    if (outcome.kind === 'already_approved') return { kind: 'decided', decision: 'approved' }
    if (outcome.kind === 'expired')
        return refuseUnlessMoved(
            refusedAs(
                409,
                'approval.expired',
                said('approval.expired', {
                    title: 'Approval deadline passed',
                    detail: 'Start a new run to ask again.'
                })
            )
        )
    // Only the requester rule depends on who asked: eligible for anyone else's run means self-approval.
    if (outcome.kind === 'ineligible')
        return refuseUnlessMoved(
            mayApprove(userId, '')
                ? refusedAs(403, 'approval.self_approval', ownRun(decision))
                : refusedAs(
                      403,
                      'approval.not_eligible',
                      said('approval.not_eligible', {
                          title: 'Not an approver of this run',
                          detail: 'Ask a project admin to allow your role or verified email, or ask another approver.'
                      })
                  )
        )
    if (outcome.kind !== 'record')
        return refuseUnlessMoved(
            outcome.kind === 'closed' ? await notWaiting(store, orgId, run) : invalidConfig
        )

    // Only the vote that would queue the run answers to the release's status and the calendar, and before
    // anyone signs in again for it.
    let completion: Completion | undefined
    if (outcome.status === 'queued') {
        // A release superseded or building again keeps its revision, and so its waiting runs (announce.ts).
        // Only the status can have left the action's targets: a publish that changes them expires the run.
        if (!matchesActionTarget(action, release.releaseTypeId, release.status, environment?.id ?? null))
            return refuseUnlessMoved(releaseUnavailable(release.status, admission.expiresAt))
        const { timezone } = policy.config.project
        const calendar = judgeCalendar(environment, now, timezone, admission.expiresAt)
        if (calendar.refusal) return refuseUnlessMoved(calendar.refusal)
        completion = { approvals: outcome.approvals, timeWindow: calendar.timeWindow, rerun: action.rerun }
    }

    // The write compares both bounds with the database's clock, so one already past there is refused here.
    const validUntil = sessionValidUntil(session, false)
    if (validUntil === undefined || !(now.getTime() < validUntil)) return refused(sessionChanged)
    const stepUpUntil = needsStepUp(action, environment) ? (sessionValidUntil(session, true) as number) : null
    if (stepUpUntil !== null && !(isFresh(session, clock.now()) && now.getTime() < stepUpUntil))
        return refuseUnlessMoved(wordedStepUp(stepUpRequired(...STEP_UP_DECISION), 'decision'))

    const evidence: EvaluatedVote = {
        voteId: ids.next(),
        runId: run.id,
        projectId: project.id,
        runVersion: run.version,
        requesterActorId: run.actorId,
        actionId: admission.actionId,
        environmentId: admission.environmentId,
        approvalsRequired: admission.approvalsRequired,
        expiresAt: admission.expiresAt,
        approvedBy,
        observed,
        session: {
            sessionId: session.session.id,
            userId,
            createdAt: session.session.createdAt,
            validUntil
        },
        admittedRevisionId: admission.configRevisionId,
        admittedHash: admitted.documentHash,
        admittedDocument: admitted.document,
        policyRevisionId: policyId,
        policyHash: policy.documentHash,
        policyDocument: policy.document,
        releaseId: admission.releaseId,
        releaseRevision: admission.releaseRevision,
        releaseRowVersion: release.rowVersion,
        stepUpUntil,
        comment
    }
    if (completion) return { kind: 'ready', status: 'queued', evidence, completion }
    const status = outcome.status as Exclude<Recorded['status'], 'queued'>
    return { kind: 'ready', status, approvals: outcome.approvals, evidence }
}

/**
 * What a cancellation reads: the run and who is asking, never its release or calendar. The admitted
 * configuration only words the refusal of a running run.
 */
export type RunCancellationReads = Pick<
    RunDecisionReads,
    | 'getProject'
    | 'getRunDetail'
    | 'databaseTime'
    | 'listApprovalCandidates'
    | 'getRunAdmission'
    | 'getRevision'
>

export type RunCancellationEvaluation =
    | { kind: 'refused'; problem: Problem }
    /** Already cancelled, and this person may cancel it: there is nothing left to write. */
    | { kind: 'cancelled'; run: StoredRunDetail }
    | { kind: 'ready'; evidence: EvaluatedCancellation }

const needsCancel: Problem = {
    ...refusedAs(
        403,
        'auth.forbidden',
        said('auth.forbidden.cancel', {
            title: 'Needs run.cancel',
            detail: 'Only the person who asked for this run, a project admin or an organization owner or admin can cancel it.'
        })
    ),
    permission: 'run.cancel'
}
const confirmFirst =
    'Grant may already have sent it to your provider and cannot tell whether it started. Check your CI or provider, and stop it there if it must not go ahead. To cancel it here all the same, which frees its lock, send the cancellation with "confirmMayStillBeRunning": true: it may still be working.'
const ended = 'It has already ended, so there is nothing to cancel.'
/** Why a run that is not cancelled already cannot be, by its status. */
const cancelStep: Record<RunStatus, string> = {
    created: 'It has not reached approval yet. Send the cancellation again in a moment.',
    // These three are refused only once a dispatch has claimed the run.
    awaiting_approval: confirmFirst,
    blocked: confirmFirst,
    queued: confirmFirst,
    running: 'It was sent to your provider. Stop it in your CI or provider.',
    succeeded: ended,
    rejected: ended,
    expired: ended,
    cancelled: ended,
    failed: ended,
    dispatch_failed:
        'Grant could not start it or lost track of it, so there is nothing to cancel here. Check your CI or provider.',
    timed_out: 'It may still be running or have succeeded. Check your CI or provider.'
}

/** The step of `cancelStep` that says the same, as `run.invalid_transition.cancel` words it. */
const CANCEL_STEPS = {
    created: 'created',
    awaiting_approval: 'confirm',
    blocked: 'confirm',
    queued: 'confirm',
    running: 'running',
    succeeded: 'ended',
    rejected: 'ended',
    expired: 'ended',
    cancelled: 'ended',
    failed: 'ended',
    dispatch_failed: 'dispatch_failed',
    timed_out: 'timed_out'
} as const satisfies Record<RunStatus, string>

/** When the run was claimed to be sent; where that cannot be read, when it was last written. */
function claimedAt({ executorState, updatedAt }: StoredRunDetail): number {
    const at = Date.parse(String(executorState?.dispatchedAt))
    return Number.isFinite(at) ? at : updatedAt.getTime()
}

/**
 * Judge a signed-in person's wish to cancel a run (12 §12.3). Permission comes before the status, so someone
 * who may not cancel learns nothing of where the run stands. There is no step-up: cancelling loosens nothing.
 * The write checks all of the evidence again. Retries follow evaluateRunDecision.
 *
 * A run marked as possibly sent is cancelled only when the person says it may still be working, and only once
 * the send itself is over: a claim older than IN_FLIGHT_GRACE_MS, longer than the job that made it lives.
 */
export async function evaluateRunCancellation(
    store: RunCancellationReads,
    { orgId, session }: OrgAccess,
    runId: string,
    comment: string | null,
    mayStillBeRunning = false
): Promise<RunCancellationEvaluation> {
    const userId = session.user.id
    const found = await findRunInOrg(store, orgId, runId)
    if (!found) return refused(runNotFound)
    const { run, project } = found
    const now = await store.databaseTime()
    const [member] = await store.listApprovalCandidates({ orgId }, project.id, now, userId)
    if (!member) return refused(runNotFound)

    const requester = run.actorId === `user:${userId}`
    const orgWide = permissionsOfOrgRole(member.orgRole).has('run.cancel')
    const roles = rolesCancellingOthers(member.projectRoles)
    if (!requester && !orgWide && !roles.length) return refused(needsCancel)
    if (run.status === 'cancelled') return { kind: 'cancelled', run }
    const cancellable = (CANCELLABLE_RUN_STATUSES as readonly RunStatus[]).includes(run.status)
    const told = `The run is ${run.status}.`
    const refuseNow = (answer: Sentences) =>
        refused({ ...refusedAs(409, 'run.invalid_transition', answer), run: runView(run) })
    const notNow = (step: (typeof CANCEL_STEPS)[RunStatus] | 'checklist' | 'by_hand', text: string) =>
        refuseNow(
            said('run.invalid_transition.cancel', {
                params: { step },
                title: 'Run cannot be cancelled',
                detail: `${told} ${text}`
            })
        )
    if (workedOn(run))
        return notNow(
            'checklist',
            `It is a checklist being worked through, so there is nothing to cancel: ${mayEndChecklist}, or it ends at its time limit.`
        )
    if (run.status === 'running' && (await finishedByHand(store, orgId, run.id)))
        return notNow('by_hand', `A person finishes this run, so there is nothing to cancel: ${endedByHand}`)
    if (!cancellable || (run.dispatchUncertain && !mayStillBeRunning))
        return notNow(CANCEL_STEPS[run.status], cancelStep[run.status])
    const over = claimedAt(run) + IN_FLIGHT_GRACE_MS
    if (run.dispatchUncertain && now.getTime() < over) {
        const afterAt = new Date(over).toISOString()

        return refuseNow(
            said('run.invalid_transition.sending', {
                params: { afterAt },
                title: 'Run cannot be cancelled',
                detail: `${told} Grant may still be sending it. Send the cancellation again after ${afterAt}.`
            })
        )
    }

    const validUntil = sessionValidUntil(session, false)
    if (validUntil === undefined || !(now.getTime() < validUntil)) return refused(cancellationSessionChanged)
    return {
        kind: 'ready',
        evidence: {
            runId: run.id,
            projectId: project.id,
            runVersion: run.version,
            status: run.status,
            requesterActorId: run.actorId,
            session: {
                sessionId: session.session.id,
                userId,
                createdAt: session.session.createdAt,
                validUntil
            },
            access: {
                userId,
                orgRole: member.orgRole,
                verifiedEmail: member.verifiedEmail,
                roles: member.projectRoles
            },
            qualifyingRoles: requester || orgWide ? null : roles,
            comment,
            // Said of a run that was never claimed, it changes nothing.
            ...(run.dispatchUncertain && { mayStillBeRunning })
        }
    }
}
