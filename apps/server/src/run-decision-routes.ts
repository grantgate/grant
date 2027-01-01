// SPDX-License-Identifier: Apache-2.0
// Approve or reject a run awaiting approval (09 §13.4, 12 §14): the approval that reaches the quorum queues
// it, and one veto closes it and releases its lock. Or cancel a run that has not been sent to a provider, or,
// on the word of a person who checked the target, one that may have been: not until 60 seconds after its
// claim, and what its workflow reports later is noted on it without reviving it.

import { type Clock, type IdGenerator, type RunApprovalDecision, storedText } from '@grantgate/core'
import {
    type RunCompletion,
    type RunDecisionStore,
    RunIdUnusableError,
    type RunReadStore
} from '@grantgate/db'
import { said, type Words } from '@grantgate/words'
import { type Context, Hono, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { describe } from './api-docs.ts'
import { readBody, readOptional } from './body.ts'
import { type ClientIp, callerOf } from './client-ip.ts'
import { type OrgAccess, type OrgAuth, orgAccess, stepUpRefusal, wordedStepUp } from './org-access.ts'
import { cursorUuid } from './paging.ts'
import { type Problem, problem } from './problem.ts'
import { rateLimit } from './rate-limit.ts'
import { type RunAuditAction, type RunAuditEvent, runAuditEvent } from './run-audit.ts'
import {
    cancellationSessionChanged,
    evaluateRunCancellation,
    evaluateRunDecision,
    findRunInOrg,
    nextStepOf,
    notWaiting,
    type RunDecisionEvaluation,
    type RunDecisionReads,
    readApprovers,
    runNotFound,
    STEP_UP_DECISION,
    sessionChanged
} from './run-decision.ts'
import * as api from './run-decision-routes.docs.ts'
import {
    accessOnceSent,
    clockSkewAnswer,
    mayCancel,
    recheckAccess,
    runView,
    unusableId
} from './run-shared.ts'
import { UNSTORABLE } from './unstorable.ts'

export interface RunDecisionRouteOptions {
    auth: OrgAuth
    store: RunDecisionReads &
        Pick<
            RunDecisionStore,
            'commitRunRejection' | 'commitRunApproval' | 'completeRunApproval' | 'commitRunCancellation'
        > &
        Pick<RunReadStore, 'listRunDecisions' | 'readStatusChange'>
    clock: Clock
    ids: IdGenerator
    log?: { error(fields: object, message: string): void }
    /** GRANT_TRUST_PROXY's address of the caller, kept with each event. */
    clientIp: ClientIp
    onEvent?: (event: RunAuditEvent) => void
}

/** The most a stored comment holds: the store's limit too. */
const MAX_COMMENT = 2000
const comment = z
    .string()
    .trim()
    .min(1)
    .max(MAX_COMMENT)
    .refine((value) => !UNSTORABLE.test(value), 'Send valid text.')
    // Free text is where a token gets pasted by mistake, and others read it. Hiding one can lengthen a
    // comment past what the store takes, so it is cut again.
    .transform((value) => storedText(value, MAX_COMMENT))
const optionalComment = z.strictObject({ comment: comment.optional() })
const rejectionBody = z.strictObject({ comment })
const sendOptional = 'Send {} or {"comment": "…"}, with a comment of 1 to 2000 characters.'
const cancellationBody = optionalComment.extend({ confirmMayStillBeRunning: z.boolean().optional() })
const sendCancellation = `${sendOptional} For a run Grant may already have sent, add "confirmMayStillBeRunning": true.`

type Noun = 'approval' | 'rejection' | 'cancellation'
/** What tells the two decisions apart. The rest of the flow is one. */
interface Kind {
    verb: 'approve' | 'reject'
    decision: RunApprovalDecision
    noun: Exclude<Noun, 'cancellation'>
    read(c: Context): ReturnType<typeof readOptional<{ comment?: string }>>
    invalid: string
    /** This person's stored decision, when it is the other one. */
    other: {
        noun: Kind['noun']
        /** The refusal while the run still waits for approval. */
        waiting: { title: string; detail: string; words: Words }
        /** The same once the run has moved on: the detail then says where the run stands. */
        moved(detail: string): { title: string; detail: string; words: Words }
    }
}
const KINDS: Kind[] = [
    {
        verb: 'approve',
        decision: 'approved',
        noun: 'approval',
        read: (c) => readOptional(c, optionalComment),
        invalid: sendOptional,
        other: {
            noun: 'rejection',
            waiting: said('approval.duplicate.rejected', {
                title: 'You already rejected this run',
                detail: 'A decision cannot be changed, so your rejection stands and the run is closed.'
            }),
            moved: (detail) =>
                said('approval.duplicate.moved_rejected', { title: 'You already rejected this run', detail })
        }
    },
    {
        verb: 'reject',
        decision: 'rejected',
        noun: 'rejection',
        read: (c) => readBody(c, rejectionBody),
        invalid: 'Send {"comment": "…"}, saying in 1 to 2000 characters why the run is rejected.',
        other: {
            noun: 'approval',
            waiting: said('approval.duplicate.approved', {
                title: 'You already approved this run',
                detail: `A decision cannot be changed, so your approval stands. If the run must not go ahead while it still waits for approval, ask another eligible approver to reject it. Also, ${mayCancel}.`
            }),
            moved: (detail) =>
                said('approval.duplicate.moved_approved', { title: 'You already approved this run', detail })
        }
    }
]

/** Writes tried for one decision or cancellation, whether each lost to contention or found stale evidence. */
const MAX_ATTEMPTS = 3

const rerunRefused: Problem = {
    status: 409,
    code: 'run.rerun_not_allowed',
    ...said('run.rerun_not_allowed.decision', {
        title: 'Rerun not allowed',
        detail: 'Your approval was not recorded, because the rerun policy of the action no longer allows this run. Reject the run to release its lock.'
    })
}

/*
 * Logs name the run and at most a code or a class: an error's message, stack and cause can quote bound values.
 * A failed commit has its SQLite code or SQLSTATE only in the store's message, and none at all from D1.
 */
const COMMIT_CODE =
    /^Could not commit the run (?:approval|rejection|cancellation|checklist tick|result) \((SQLITE_[A-Z0-9_]+|SQLSTATE [0-9A-Z]{5})\)/
export const commitCode = (error: unknown) =>
    error instanceof Error ? COMMIT_CODE.exec(error.message)?.[1] : undefined
const className = (error: unknown) => (error instanceof Error ? error.constructor.name : typeof error)

type Env = { Variables: { access: OrgAccess } }
type Ready = Extract<RunDecisionEvaluation, { kind: 'ready' }>
const capital = (noun: Noun) => noun.charAt(0).toUpperCase() + noun.slice(1)
/** What one attempt found: the answer, that the run moved during the reads, or the write to try. */
type Judged = Response | 'moved' | (() => Promise<Response | undefined>)
/** What the flow says of the request it is carrying out. */
interface Sending {
    noun: Noun
    changed: Problem
    /** What kept changing, when the attempts ran out. */
    moving: string
}

export function runDecisionRoutes({
    auth,
    store,
    clock,
    ids,
    log,
    clientIp,
    onEvent
}: RunDecisionRouteOptions) {
    const app = new Hono<Env>()
    // One counter for decisions and cancellations.
    const rate = rateLimit({ max: 30, windowMs: 60_000, clock })
    const retry = (c: Context, code: string, answer: { title: string; detail: string; words: Words }) =>
        problem(c, { status: 503, code, ...answer }, { 'retry-after': '1' })

    /** Records what a person did to a run once the write that changed it has won. Never fails the request. */
    const told = async (
        c: Context,
        who: { orgId: string; userId: string },
        type: RunAuditAction,
        runId: string,
        reason: string | null,
        at?: Date
    ) => {
        if (!onEvent) return
        try {
            const event = await runAuditEvent(store, {
                type,
                orgId: who.orgId,
                actor: `user:${who.userId}`,
                runId,
                ...(reason !== null && { reason }),
                ...(at !== undefined && { at }),
                ...callerOf(c, clientIp)
            })
            if (event) onEvent(event)
        } catch (error) {
            log?.error({ runId, errorName: className(error) }, 'could not read a run for its audit event')
        }
    }

    /** The stored decision of this person, with the time and comment it was recorded with. */
    const storedDecision = async (
        c: Context,
        orgId: string,
        userId: string,
        runId: string,
        decision: RunApprovalDecision
    ) => {
        try {
            const row = (await store.listRunDecisions({ orgId }, runId)).find(
                (each) => each.approverId === userId && each.decision === decision
            )
            if (!row) return
            await told(
                c,
                { orgId, userId },
                decision === 'approved' ? 'run.approved' : 'run.rejected',
                runId,
                row.comment,
                row.createdAt
            )
        } catch (error) {
            log?.error(
                { runId, errorName: className(error) },
                'could not read a stored decision for its audit event'
            )
        }
    }

    /** The cancellation this person stored, with the time and comment it was recorded with. */
    const storedCancellation = async (c: Context, orgId: string, userId: string, runId: string) => {
        try {
            const change = await store.readStatusChange({ orgId }, runId, 'cancelled')
            if (change?.actor !== `user:${userId}`) return
            const comment = typeof change.payload.comment === 'string' ? change.payload.comment : null
            await told(c, { orgId, userId }, 'run.cancelled', runId, comment, change.createdAt)
        } catch (error) {
            log?.error(
                { runId, errorName: className(error) },
                'could not read a stored cancellation for its audit event'
            )
        }
    }

    /** The run as it is now, for a request known to be stored. */
    const recorded = async (c: Context, noun: Noun, orgId: string, runId: string) => {
        let errorName: string | undefined
        try {
            const found = await findRunInOrg(store, orgId, runId)
            if (found) return c.json({ run: runView(found.run) })
        } catch (error) {
            errorName = className(error)
        }
        log?.error({ runId, errorName }, `could not read a run after its ${noun} was stored`)
        return retry(
            c,
            'run.decision_recorded',
            said('run.decision_recorded', {
                params: { noun },
                title: `${capital(noun)} recorded, run not read`,
                detail: `Your ${noun} is recorded. Send it again to see the status of the run.`
            })
        )
    }

    /** Their other decision stands. The run goes with the answer when it can be read, as with notWaiting. */
    const duplicate = async (c: Context, { other }: Kind, orgId: string, runId: string) => {
        const stands: Problem = { status: 409, code: 'approval.duplicate', ...other.waiting }
        try {
            const found = await findRunInOrg(store, orgId, runId)
            if (found) {
                const { status } = found.run
                const next = await nextStepOf(store, orgId, found.run)
                const since = `Your ${other.noun} was recorded. The run is ${status}. ${next.text}`
                return problem(c, {
                    ...stands,
                    ...(status !== 'awaiting_approval' && other.moved(since)),
                    run: runView(found.run)
                })
            }
        } catch (error) {
            log?.error(
                { runId, errorName: className(error) },
                'could not read a run for a duplicate decision'
            )
        }
        return problem(c, stands)
    }

    /** The write failed without saying whether it happened: answer only from what can be read back. */
    const confirm = async (
        c: Context<Env>,
        { noun, changed }: Sending,
        runId: string,
        failure: unknown,
        readBack: (access: OrgAccess) => Promise<Response | undefined>
    ) => {
        const written = { runId, code: commitCode(failure), errorName: className(failure) }
        log?.error(written, `a run ${noun} write failed with an unknown outcome`)
        try {
            const renewed = await recheckAccess(c, auth, c.get('access'), changed)
            const answered = renewed.ok ? await readBack(renewed.access) : undefined
            if (answered) return answered
        } catch (error) {
            log?.error({ runId, errorName: className(error) }, `could not read back a run ${noun}`)
        }
        log?.error({ runId }, `could not confirm a run ${noun} write outcome`)
        return retry(
            c,
            'run.write_unconfirmed',
            said('run.decision_unconfirmed', {
                params: { noun },
                title: `Could not confirm the ${noun}`,
                detail: 'It may or may not be recorded. Send it again to find out; it is never recorded twice.'
            })
        )
    }

    /** One attempt to store a judged decision. Only the vote that reaches the quorum queues the run. */
    const write = async (orgId: string, judged: Ready): Promise<RunCompletion> => {
        const scope = { orgId }
        if (judged.status === 'queued') {
            const input = { ...judged.evidence, ...judged.completion, dispatchJobId: ids.next() }
            return store.completeRunApproval(scope, input)
        }
        const stored =
            judged.status === 'rejected'
                ? await store.commitRunRejection(scope, judged.evidence)
                : await store.commitRunApproval(scope, { ...judged.evidence, approvals: judged.approvals })
        return stored ? 'recorded' : 'stale'
    }

    const admit: MiddlewareHandler<Env> = async (c, next) => {
        const allowed = await orgAccess(c, auth)
        if (!allowed.ok) return allowed.response
        if (!rate.take(allowed.access.session.user.id)) {
            return problem(
                c,
                {
                    status: 429,
                    code: 'rate_limited',
                    ...said('rate_limited.run_decisions', {
                        title: 'Too many run decisions',
                        detail: 'You can send up to 30 approvals, rejections and cancellations per minute in total. Wait a minute, then retry.'
                    })
                },
                { 'retry-after': '60' }
            )
        }
        c.set('access', allowed.access)
        await next()
    }

    const invalid = (c: Context, noun: Noun, detail: string, errors: unknown) =>
        problem(c, {
            status: 422,
            code: 'validation.failed',
            title: `Invalid ${noun}`,
            detail,
            errors
        })

    /**
     * Judge and write for one request, at most MAX_ATTEMPTS times: again when the run moves between the read
     * and the write, or the database is busy.
     */
    const settle = async (
        c: Context<Env>,
        sending: Sending,
        runId: string,
        judge: (access: OrgAccess) => Promise<Judged>,
        readBack: (access: OrgAccess) => Promise<Response | undefined>
    ) => {
        const { noun, changed, moving } = sending
        const first = c.get('access')
        let access = first
        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
            let judged: Judged
            try {
                // Someone who lost access since the last attempt learns nothing more about the run.
                if (attempt > 0) {
                    const renewed = await recheckAccess(c, auth, first, changed)
                    if (!renewed.ok) return renewed.response
                    access = renewed.access
                }
                judged = await judge(access)
            } catch (error) {
                const failed = { runId, errorName: className(error) }
                log?.error(failed, `could not read the evidence for a run ${noun}`)
                return retry(
                    c,
                    'run.snapshot_unavailable',
                    said('run.snapshot_unavailable.decision', {
                        params: { noun },
                        title: 'Could not check the run',
                        detail: `This request recorded nothing. Send the ${noun} again.`
                    })
                )
            }
            if (judged === 'moved') continue
            if (typeof judged !== 'function') return judged
            try {
                const answered = await judged()
                if (answered) return answered
            } catch (error) {
                if (error instanceof RunIdUnusableError) {
                    log?.error(
                        { runId },
                        `cannot record a run ${noun}: an account id is not as Grant writes ids`
                    )
                    const refusal =
                        noun === 'cancellation'
                            ? unusableId(
                                  'run.unusable_id.cancel',
                                  'Meanwhile someone else can cancel it: a project admin, an organization owner or admin, or whoever asked for the run if that was not you.'
                              )
                            : unusableId(
                                  'run.unusable_id.decision',
                                  'Meanwhile another approver can decide on the run, and its lock is also freed when the approval deadline passes.'
                              )
                    return problem(c, refusal)
                }
                // run.busy rolled back completely. Anything else may have been written.
                if ((error as { code?: unknown }).code !== 'run.busy')
                    return confirm(c, sending, runId, error, readBack)
            }
        }
        log?.error({ runId }, `gave up on a run ${noun} after repeated contention or changes`)
        // A sign-in the database has not seen start reads as changed evidence on every attempt.
        const skewed = await clockSkewAnswer(c, store, access.session)
        if (skewed) return skewed
        const busy = {
            title: 'The run is busy',
            detail: `This request recorded nothing, because ${moving} kept changing, or the database is busy. Send the ${noun} again.`
        }
        return retry(
            c,
            'run.busy',
            noun === 'cancellation'
                ? said('run.busy.cancel', busy)
                : said('run.busy.decision', { params: { noun }, ...busy })
        )
    }

    const decide = async (c: Context<Env>, kind: Kind) => {
        const { noun, decision } = kind
        const body = await kind.read(c)
        if (!body.ok) return invalid(c, noun, kind.invalid, body.issues)
        const runId = cursorUuid(c.req.param('runId'))
        if (!runId) return problem(c, runNotFound)

        const judge = async (access: OrgAccess): Promise<Judged> => {
            const judged = await evaluateRunDecision({ store, clock, ids }, access, runId, {
                decision,
                comment: body.value.comment ?? null
            })
            if (judged.kind === 'refused') {
                // Said once the run and the calendar hold nothing against it: then as the person can act.
                if (judged.problem.code !== 'auth.step_up_required') return problem(c, judged.problem)
                const { id } = access.session.user
                const refusal = await stepUpRefusal(auth, id, ...STEP_UP_DECISION, true, 'decision')
                return problem(c, wordedStepUp(refusal, 'decision'))
            }
            if (judged.kind === 'moved') return 'moved'
            if (judged.kind === 'decided') {
                if (judged.decision !== decision) return duplicate(c, kind, access.orgId, runId)
                await storedDecision(c, access.orgId, access.session.user.id, runId, decision)
                return recorded(c, noun, access.orgId, runId)
            }
            const who = { orgId: access.orgId, userId: access.session.user.id }
            return async () => {
                const written = await write(access.orgId, judged)
                if (written === 'recorded') {
                    await told(
                        c,
                        who,
                        decision === 'approved' ? 'run.approved' : 'run.rejected',
                        runId,
                        body.value.comment ?? null
                    )
                    return recorded(c, noun, access.orgId, runId)
                }
                if (written === 'rerun') return problem(c, rerunRefused)
                return undefined
            }
        }
        const readBack = async ({ orgId, session }: OrgAccess) => {
            const userId = session.user.id
            // The run before the decision: one landing between the two reads is still seen.
            const found = await findRunInOrg(store, orgId, runId)
            // Only someone who may still decide on the run is told what became of it.
            if (!found || !(await readApprovers(store, orgId, found.project.id, userId)).permitted) return
            const stored = await store.getRunApprovalDecision({ orgId }, found.run.id, userId)
            if (stored === decision) {
                await storedDecision(c, orgId, userId, runId, decision)
                return recorded(c, noun, orgId, runId)
            }
            if (stored) return duplicate(c, kind, orgId, runId)
            if (found.run.status !== 'awaiting_approval')
                return problem(c, await notWaiting(store, orgId, found.run))
        }
        const sending = { noun, changed: sessionChanged, moving: 'the run or its configuration' }
        return settle(c, sending, runId, judge, readBack)
    }

    const cancel = async (c: Context<Env>) => {
        const noun: Noun = 'cancellation'
        const body = await readOptional(c, cancellationBody)
        if (!body.ok) return invalid(c, noun, sendCancellation, body.issues)
        const runId = cursorUuid(c.req.param('runId'))
        if (!runId) return problem(c, runNotFound)
        const { comment = null, confirmMayStillBeRunning } = body.value

        const evaluate = (access: OrgAccess) =>
            evaluateRunCancellation(store, access, runId, comment, confirmMayStillBeRunning)
        const judge = async (access: OrgAccess): Promise<Judged> => {
            const judged = await evaluate(access)
            if (judged.kind === 'refused') return problem(c, judged.problem)
            if (judged.kind === 'cancelled') {
                await storedCancellation(c, access.orgId, access.session.user.id, runId)
                return c.json({ run: runView(judged.run) })
            }
            const { orgId } = access
            return async () => {
                if (!(await store.commitRunCancellation({ orgId }, judged.evidence))) return undefined
                await told(c, { orgId, userId: access.session.user.id }, 'run.cancelled', runId, comment)
                return recorded(c, noun, orgId, runId)
            }
        }
        // Only what says where the run stands answers: that it is cancelled, or can no longer be.
        const readBack = async (access: OrgAccess) => {
            const judged = await evaluate(access)
            if (judged.kind === 'cancelled') {
                await storedCancellation(c, access.orgId, access.session.user.id, runId)
                return c.json({ run: runView(judged.run) })
            }
            if (judged.kind === 'refused' && judged.problem.run) return problem(c, judged.problem)
        }
        const sending = { noun, changed: cancellationSessionChanged, moving: 'the run' }
        return settle(c, sending, runId, judge, readBack)
    }

    const limit = (noun: Noun) =>
        bodyLimit({
            maxSize: 64 * 1024,
            onError: (c) =>
                problem(c, {
                    status: 413,
                    code: 'request.too_large',
                    title: `${capital(noun)} too large`,
                    detail: 'Send no more than 64 KB.'
                })
        })
    app.post('/:runId/approve', describe(api.approve, optionalComment))
    app.post('/:runId/reject', describe(api.reject, rejectionBody))
    app.post('/:runId/cancel', describe(api.cancel, cancellationBody))
    for (const kind of KINDS) {
        const arrived = accessOnceSent(auth, sessionChanged)
        app.post(`/:runId/${kind.verb}`, admit, limit(kind.noun), arrived, (c) => decide(c, kind))
    }
    app.post('/:runId/cancel', admit, limit('cancellation'), cancel)

    return app
}
