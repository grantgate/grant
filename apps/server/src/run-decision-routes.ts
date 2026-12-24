// SPDX-License-Identifier: Apache-2.0
// Reject a run awaiting approval: one veto closes it and releases its lock (09 §13.4, 12 §14).

import type { Clock, IdGenerator } from '@grantgate/core'
import type { RunDecisionStore } from '@grantgate/db'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { readBody } from './body.ts'
import { type OrgAccess, type OrgAuth, orgAccess } from './org-access.ts'
import { cursorUuid } from './paging.ts'
import { type Problem, problem } from './problem.ts'
import { rateLimit } from './rate-limit.ts'
import {
    evaluateRunDecision,
    findRunInOrg,
    nextStep,
    notWaiting,
    type RunDecisionReads,
    readApprovers,
    runNotFound,
    sessionChanged
} from './run-decision.ts'
import { runView } from './run-shared.ts'
import { UNSTORABLE } from './unstorable.ts'

export interface RunDecisionRouteOptions {
    auth: OrgAuth
    store: RunDecisionReads & Pick<RunDecisionStore, 'commitRunRejection'>
    clock: Clock
    ids: IdGenerator
    log?: { error(fields: object, message: string): void }
}

const bodySchema = z.strictObject({
    comment: z
        .string()
        .trim()
        .min(1)
        .max(2000)
        .refine((value) => !UNSTORABLE.test(value), 'Send valid text.')
})

/** Writes tried for one request, whether each lost to contention or found its evidence changed. */
const MAX_ATTEMPTS = 3

const alreadyApproved: Problem = {
    status: 409,
    code: 'approval.duplicate',
    title: 'You already approved this run',
    detail: 'A decision cannot be changed, so your approval stands. If the run must not go ahead while it still waits for approval, ask another eligible approver to reject it.'
}

/*
 * Logs name the run and at most a code or a class: an error's message, stack and cause can quote bound values.
 * A failed commit has its SQLite code or SQLSTATE only in the store's message, and none at all from D1.
 */
const COMMIT_CODE = /^Could not commit the run rejection \((SQLITE_[A-Z0-9_]+|SQLSTATE [0-9A-Z]{5})\)/
const commitCode = (error: unknown) =>
    error instanceof Error ? COMMIT_CODE.exec(error.message)?.[1] : undefined
const className = (error: unknown) => (error instanceof Error ? error.constructor.name : typeof error)

export function runDecisionRoutes({ auth, store, clock, ids, log }: RunDecisionRouteOptions) {
    const app = new Hono<{ Variables: { access: OrgAccess } }>()
    const rate = rateLimit({ max: 30, windowMs: 60_000, clock })
    const limit = bodyLimit({
        maxSize: 64 * 1024,
        onError: (c) =>
            problem(c, {
                status: 413,
                code: 'request.too_large',
                title: 'Rejection too large',
                detail: 'Send no more than 64 KB.'
            })
    })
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

    /** The run as it is now, for a rejection known to be stored. */
    const rejected = async (c: Context, orgId: string, runId: string) => {
        let errorName: string | undefined
        try {
            const found = await findRunInOrg(store, orgId, runId)
            if (found) return c.json({ run: runView(found.run) })
        } catch (error) {
            errorName = className(error)
        }
        log?.error({ runId, errorName }, 'could not read a run after its rejection was stored')
        return retry(
            c,
            'run.decision_recorded',
            'Rejection recorded, run not read',
            'Your rejection is recorded. Send it again to see the status of the run.'
        )
    }

    /** Their approval stands. The run goes with the answer when it can be read, as with notWaiting. */
    const duplicate = async (c: Context, orgId: string, runId: string) => {
        try {
            const found = await findRunInOrg(store, orgId, runId)
            if (found) {
                const { status } = found.run
                const detail =
                    status === 'awaiting_approval'
                        ? alreadyApproved.detail
                        : `Your approval was recorded. The run is ${status}. ${nextStep[status]}`
                return problem(c, { ...alreadyApproved, detail, run: runView(found.run) })
            }
        } catch (error) {
            log?.error(
                { runId, errorName: className(error) },
                'could not read a run for a duplicate decision'
            )
        }
        return problem(c, alreadyApproved)
    }

    /** The write failed without saying whether it happened: answer only from what can be read back. */
    const confirm = async (c: Context, first: OrgAccess, runId: string, failure: unknown) => {
        const written = { runId, code: commitCode(failure), errorName: className(failure) }
        log?.error(written, 'a run rejection write failed with an unknown outcome')
        try {
            if ((await recheck(c, first)).ok) {
                const { orgId } = first
                const userId = first.session.user.id
                // The run before the decision: a rejection landing between the two reads is still seen.
                const found = await findRunInOrg(store, orgId, runId)
                // Only someone who may still decide on the run is told what became of it.
                if (found && (await readApprovers(store, orgId, found.project.id, userId)).permitted) {
                    const decision = await store.getRunApprovalDecision({ orgId }, found.run.id, userId)
                    if (decision === 'rejected') return rejected(c, orgId, runId)
                    if (decision === 'approved') return duplicate(c, orgId, runId)
                    if (found.run.status !== 'awaiting_approval') return problem(c, notWaiting(found.run))
                }
            }
        } catch (error) {
            log?.error({ runId, errorName: className(error) }, 'could not read back a run rejection')
        }
        log?.error({ runId }, 'could not confirm a run rejection write outcome')
        return retry(
            c,
            'run.write_unconfirmed',
            'Could not confirm the rejection',
            'It may or may not be recorded. Send it again to find out; it is never recorded twice.'
        )
    }

    app.post(
        '/:runId/reject',
        async (c, next) => {
            const allowed = await orgAccess(c, auth)
            if (!allowed.ok) return allowed.response
            if (!rate.take(allowed.access.session.user.id)) {
                return problem(
                    c,
                    {
                        status: 429,
                        code: 'rate_limited',
                        title: 'Too many run rejections',
                        detail: 'You can send up to 30 rejections per minute. Wait a minute, then retry.'
                    },
                    { 'retry-after': '60' }
                )
            }
            c.set('access', allowed.access)
            await next()
        },
        limit,
        async (c) => {
            const body = await readBody(c, bodySchema)
            if (!body.ok)
                return problem(c, {
                    status: 422,
                    code: 'validation.failed',
                    title: 'Invalid rejection',
                    detail: 'Send {"comment": "…"}, saying in 1 to 2000 characters why the run is rejected.',
                    errors: body.issues
                })
            const runId = cursorUuid(c.req.param('runId'))
            if (!runId) return problem(c, runNotFound)

            const first = c.get('access')
            let access = first
            for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
                let judged: Awaited<ReturnType<typeof evaluateRunDecision>>
                try {
                    // Someone who lost access since the last attempt learns nothing more about the run.
                    if (attempt > 0) {
                        const renewed = await recheck(c, first)
                        if (!renewed.ok) return renewed.response
                        access = renewed.access
                    }
                    judged = await evaluateRunDecision({ store, clock, ids }, access, runId, {
                        decision: 'rejected',
                        comment: body.value.comment
                    })
                } catch (error) {
                    const failed = { runId, errorName: className(error) }
                    log?.error(failed, 'could not read the evidence for a run rejection')
                    return retry(
                        c,
                        'run.snapshot_unavailable',
                        'Could not check the run',
                        'This request recorded nothing. Send the rejection again.'
                    )
                }
                if (judged.kind === 'refused') return problem(c, judged.problem)
                if (judged.kind === 'moved') continue
                if (judged.kind === 'decided')
                    return judged.decision === 'rejected'
                        ? rejected(c, access.orgId, runId)
                        : duplicate(c, access.orgId, runId)
                try {
                    if (await store.commitRunRejection({ orgId: access.orgId }, judged.evidence))
                        return rejected(c, access.orgId, runId)
                } catch (error) {
                    // run.busy rolled back completely. Anything else may have been written.
                    if ((error as { code?: unknown }).code !== 'run.busy')
                        return confirm(c, first, runId, error)
                }
            }
            log?.error({ runId }, 'gave up on a run rejection after repeated contention or changes')
            return retry(
                c,
                'run.busy',
                'The run is busy',
                'This request recorded nothing, because the run or its configuration kept changing, or the database is busy. Send the rejection again.'
            )
        }
    )

    return app
}
