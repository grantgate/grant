// SPDX-License-Identifier: Apache-2.0
// Approve or reject a run awaiting approval (09 §13.4, 12 §14): the approval that reaches the quorum queues
// it, and one veto closes it and releases its lock.

import type { Clock, IdGenerator, RunApprovalDecision } from '@grantgate/core'
import type { RunCompletion, RunDecisionStore } from '@grantgate/db'
import { type Context, Hono, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { readBody, readOptional } from './body.ts'
import { type OrgAccess, type OrgAuth, orgAccess } from './org-access.ts'
import { cursorUuid } from './paging.ts'
import { type Problem, problem } from './problem.ts'
import { rateLimit } from './rate-limit.ts'
import {
    evaluateRunDecision,
    findRunInOrg,
    nextStep,
    notWaiting,
    type RunDecisionEvaluation,
    type RunDecisionReads,
    readApprovers,
    runNotFound,
    sessionChanged
} from './run-decision.ts'
import { runView } from './run-shared.ts'
import { UNSTORABLE } from './unstorable.ts'

export interface RunDecisionRouteOptions {
    auth: OrgAuth
    store: RunDecisionReads &
        Pick<RunDecisionStore, 'commitRunRejection' | 'commitRunApproval' | 'completeRunApproval'>
    clock: Clock
    ids: IdGenerator
    log?: { error(fields: object, message: string): void }
}

const comment = z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .refine((value) => !UNSTORABLE.test(value), 'Send valid text.')
const approvalBody = z.strictObject({ comment: comment.optional() })
const rejectionBody = z.strictObject({ comment })

type Noun = 'approval' | 'rejection'
/** What tells the two decisions apart. The rest of the flow is one. */
interface Kind {
    verb: 'approve' | 'reject'
    decision: RunApprovalDecision
    noun: Noun
    read(c: Context): ReturnType<typeof readOptional<{ comment?: string }>>
    invalid: string
    /** This person's stored decision, when it is the other one. */
    other: { noun: Noun; title: string; detail: string }
}
const KINDS: Kind[] = [
    {
        verb: 'approve',
        decision: 'approved',
        noun: 'approval',
        read: (c) => readOptional(c, approvalBody),
        invalid: 'Send {} or {"comment": "…"}, with a comment of 1 to 2000 characters.',
        other: {
            noun: 'rejection',
            title: 'You already rejected this run',
            detail: 'A decision cannot be changed, so your rejection stands and the run is closed.'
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
            title: 'You already approved this run',
            detail: 'A decision cannot be changed, so your approval stands. If the run must not go ahead while it still waits for approval, ask another eligible approver to reject it.'
        }
    }
]

/** Writes tried for one request, whether each lost to contention or found its evidence changed. */
const MAX_ATTEMPTS = 3

const rerunRefused: Problem = {
    status: 409,
    code: 'run.rerun_not_allowed',
    title: 'Rerun not allowed',
    detail: 'Your approval was not recorded, because the rerun policy of the action no longer allows this run. Reject the run to release its lock.'
}

/*
 * Logs name the run and at most a code or a class: an error's message, stack and cause can quote bound values.
 * A failed commit has its SQLite code or SQLSTATE only in the store's message, and none at all from D1.
 */
const COMMIT_CODE =
    /^Could not commit the run (?:approval|rejection) \((SQLITE_[A-Z0-9_]+|SQLSTATE [0-9A-Z]{5})\)/
const commitCode = (error: unknown) =>
    error instanceof Error ? COMMIT_CODE.exec(error.message)?.[1] : undefined
const className = (error: unknown) => (error instanceof Error ? error.constructor.name : typeof error)

type Env = { Variables: { access: OrgAccess } }
type Ready = Extract<RunDecisionEvaluation, { kind: 'ready' }>
const capital = (noun: Noun) => (noun === 'approval' ? 'Approval' : 'Rejection')

export function runDecisionRoutes({ auth, store, clock, ids, log }: RunDecisionRouteOptions) {
    const app = new Hono<Env>()
    // One counter for both decisions.
    const rate = rateLimit({ max: 30, windowMs: 60_000, clock })
    const retry = (c: Context, code: string, title: string, detail: string) =>
        problem(c, { status: 503, code, title, detail }, { 'retry-after': '1' })

    /** The same person, organization and session as the request began with, or the refusal. */
    const recheck = async (c: Context, first: OrgAccess) => {
        const renewed = await orgAccess(c, auth)
        if (!renewed.ok) return renewed
        const { orgId, session } = renewed.access
        return orgId === first.orgId &&
            session.user.id === first.session.user.id &&
            session.session.id === first.session.session.id &&
            session.session.createdAt.getTime() === first.session.session.createdAt.getTime()
            ? renewed
            : { ok: false as const, response: problem(c, sessionChanged) }
    }

    /** The run as it is now, for a decision known to be stored. */
    const recorded = async (c: Context, { noun }: Kind, orgId: string, runId: string) => {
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
            `${capital(noun)} recorded, run not read`,
            `Your ${noun} is recorded. Send it again to see the status of the run.`
        )
    }

    /** Their other decision stands. The run goes with the answer when it can be read, as with notWaiting. */
    const duplicate = async (c: Context, { other }: Kind, orgId: string, runId: string) => {
        const { title, detail } = other
        const stands: Problem = { status: 409, code: 'approval.duplicate', title, detail }
        try {
            const found = await findRunInOrg(store, orgId, runId)
            if (found) {
                const { status } = found.run
                const since = `Your ${other.noun} was recorded. The run is ${status}. ${nextStep[status]}`
                return problem(c, {
                    ...stands,
                    detail: status === 'awaiting_approval' ? detail : since,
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
    const confirm = async (c: Context, kind: Kind, first: OrgAccess, runId: string, failure: unknown) => {
        const { noun } = kind
        const written = { runId, code: commitCode(failure), errorName: className(failure) }
        log?.error(written, `a run ${noun} write failed with an unknown outcome`)
        try {
            if ((await recheck(c, first)).ok) {
                const { orgId } = first
                const userId = first.session.user.id
                // The run before the decision: one landing between the two reads is still seen.
                const found = await findRunInOrg(store, orgId, runId)
                // Only someone who may still decide on the run is told what became of it.
                if (found && (await readApprovers(store, orgId, found.project.id, userId)).permitted) {
                    const decision = await store.getRunApprovalDecision({ orgId }, found.run.id, userId)
                    if (decision === kind.decision) return recorded(c, kind, orgId, runId)
                    if (decision) return duplicate(c, kind, orgId, runId)
                    if (found.run.status !== 'awaiting_approval') return problem(c, notWaiting(found.run))
                }
            }
        } catch (error) {
            log?.error({ runId, errorName: className(error) }, `could not read back a run ${noun}`)
        }
        log?.error({ runId }, `could not confirm a run ${noun} write outcome`)
        return retry(
            c,
            'run.write_unconfirmed',
            `Could not confirm the ${noun}`,
            'It may or may not be recorded. Send it again to find out; it is never recorded twice.'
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
                    title: 'Too many run decisions',
                    detail: 'You can send up to 30 approvals and rejections per minute in total. Wait a minute, then retry.'
                },
                { 'retry-after': '60' }
            )
        }
        c.set('access', allowed.access)
        await next()
    }

    const decide = async (c: Context<Env>, kind: Kind) => {
        const { noun, decision } = kind
        const body = await kind.read(c)
        if (!body.ok)
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                title: `Invalid ${noun}`,
                detail: kind.invalid,
                errors: body.issues
            })
        const runId = cursorUuid(c.req.param('runId'))
        if (!runId) return problem(c, runNotFound)

        const first = c.get('access')
        let access = first
        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
            let judged: RunDecisionEvaluation
            try {
                // Someone who lost access since the last attempt learns nothing more about the run.
                if (attempt > 0) {
                    const renewed = await recheck(c, first)
                    if (!renewed.ok) return renewed.response
                    access = renewed.access
                }
                judged = await evaluateRunDecision({ store, clock, ids }, access, runId, {
                    decision,
                    comment: body.value.comment ?? null
                })
            } catch (error) {
                const failed = { runId, errorName: className(error) }
                log?.error(failed, `could not read the evidence for a run ${noun}`)
                return retry(
                    c,
                    'run.snapshot_unavailable',
                    'Could not check the run',
                    `This request recorded nothing. Send the ${noun} again.`
                )
            }
            if (judged.kind === 'refused') return problem(c, judged.problem)
            if (judged.kind === 'moved') continue
            if (judged.kind === 'decided')
                return judged.decision === decision
                    ? recorded(c, kind, access.orgId, runId)
                    : duplicate(c, kind, access.orgId, runId)
            try {
                const written = await write(access.orgId, judged)
                if (written === 'recorded') return recorded(c, kind, access.orgId, runId)
                if (written === 'rerun') return problem(c, rerunRefused)
            } catch (error) {
                // run.busy rolled back completely. Anything else may have been written.
                if ((error as { code?: unknown }).code !== 'run.busy')
                    return confirm(c, kind, first, runId, error)
            }
        }
        log?.error({ runId }, `gave up on a run ${noun} after repeated contention or changes`)
        return retry(
            c,
            'run.busy',
            'The run is busy',
            `This request recorded nothing, because the run or its configuration kept changing, or the database is busy. Send the ${noun} again.`
        )
    }

    for (const kind of KINDS) {
        const limit = bodyLimit({
            maxSize: 64 * 1024,
            onError: (c) =>
                problem(c, {
                    status: 413,
                    code: 'request.too_large',
                    title: `${capital(kind.noun)} too large`,
                    detail: 'Send no more than 64 KB.'
                })
        })
        app.post(`/:runId/${kind.verb}`, admit, limit, (c) => decide(c, kind))
    }

    return app
}
