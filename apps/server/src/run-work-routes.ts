// SPDX-License-Identifier: Apache-2.0
// Tick an item of a running checklist, or say how a run of result mode `manual` went, as a signed-in person
// (09 §13.4, .plan/11 §19). `finish` shares its path with the run callbacks: a run token is theirs, a session
// is answered here, and a request with both is refused.

import { RUN_TOKEN_PREFIX } from '@grantgate/auth'
import { type Clock, storedText } from '@grantgate/core'
import { RunIdUnusableError, type RunReadStore, type RunWorkStore } from '@grantgate/db'
import { said, type Words } from '@grantgate/words'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { describe } from './api-docs.ts'
import { readBody } from './body.ts'
import { type ClientIp, callerOf } from './client-ip.ts'
import { type OrgAccess, type OrgAuth, orgAccess } from './org-access.ts'
import { cursorUuid } from './paging.ts'
import { type Problem, problem } from './problem.ts'
import { rateLimit } from './rate-limit.ts'
import { type RunAuditEvent, runAuditEvent } from './run-audit.ts'
import { runNotFound } from './run-decision.ts'
import { commitCode } from './run-decision-routes.ts'
import { clockSkewAnswer, recheckAccess, runView, unusableId } from './run-shared.ts'
import {
    evaluateRunWork,
    progressOf,
    type RunWorkEvaluation,
    type RunWorkReads,
    type RunWorkRequest,
    workSessionChanged
} from './run-work.ts'
import * as api from './run-work-routes.docs.ts'
import { BEARER } from './runs.ts'
import { UNSTORABLE } from './unstorable.ts'

export interface RunWorkRouteOptions {
    auth: OrgAuth
    store: RunWorkReads & RunWorkStore & Pick<RunReadStore, 'readStatusChange'>
    clock: Clock
    /** Whether a request's cookies carry Grant's session. */
    signedIn(cookie: string | undefined): boolean
    /** Whether the run callbacks are mounted behind these routes. */
    callbacks: boolean
    log?: { error(fields: object, message: string): void }
    /** GRANT_TRUST_PROXY's address of the caller, kept with each event. */
    clientIp: ClientIp
    onEvent?: (event: RunAuditEvent) => void
}

/** Writes tried for one request, whether each lost to contention or found stale evidence. */
const MAX_ATTEMPTS = 3
/** Characters of a note, both as sent and as kept. */
const MAX_NOTE_LENGTH = 2000

const text = (max: number) =>
    z
        .string()
        .min(1)
        .max(max)
        .refine((value) => !UNSTORABLE.test(value), 'Send valid text.')
const tickBody = z.strictObject({ itemId: text(100), checked: z.boolean() })
const finishBody = z.strictObject({
    status: z.enum(['succeeded', 'failed']),
    note: text(MAX_NOTE_LENGTH).trim().min(1).optional()
})

const bothCredentials: Problem = {
    status: 400,
    code: 'auth.ambiguous',
    title: 'Two kinds of credentials',
    detail: 'Send either the session cookie, to finish the run yourself, or the run token, to report for its workflow. Not both.'
}

const className = (error: unknown) => (error instanceof Error ? error.constructor.name : typeof error)

type Ready = Extract<RunWorkEvaluation, { kind: 'ready' }>
/** One write of what was judged: false when the evidence no longer matched, so judge again. */
type Commit = (orgId: string, ready: Ready) => Promise<boolean>

export function runWorkRoutes({
    auth,
    store,
    clock,
    signedIn,
    callbacks,
    log,
    clientIp,
    onEvent
}: RunWorkRouteOptions) {
    const app = new Hono()
    // A checklist has up to 30 items, ticked one by one.
    const rate = rateLimit({ max: 120, windowMs: 60_000, clock })
    const retry = (c: Context, code: string, answer: { title: string; detail: string; words: Words }) =>
        problem(c, { status: 503, code, ...answer }, { 'retry-after': '1' })

    const answer = (c: Context, { run, checklist }: Pick<Ready, 'run' | 'checklist'>) =>
        c.json({
            run: runView(run),
            ...(checklist && { checklist: progressOf(checklist, run) })
        } satisfies z.infer<typeof api.work>)

    /** Confirms this person's own finish of the run, and records it with the time it was stored. */
    const finishedAudit = async (
        c: Context,
        access: OrgAccess,
        runId: string,
        status: 'succeeded' | 'failed'
    ) => {
        if (!onEvent) return
        try {
            const change = await store.readStatusChange({ orgId: access.orgId }, runId, status)
            if (change?.actor !== `user:${access.session.user.id}`) return
            // Only the note that was stored: a retry may carry another.
            const storedNote = typeof change.payload.note === 'string' ? change.payload.note : null
            const event = await runAuditEvent(store, {
                type: 'run.finished',
                orgId: access.orgId,
                actor: `user:${access.session.user.id}`,
                runId,
                ...(storedNote !== null && { reason: storedNote }),
                at: change.createdAt,
                ...callerOf(c, clientIp)
            })
            if (event) onEvent(event)
        } catch (error) {
            log?.error(
                { runId, errorName: error instanceof Error ? error.name : typeof error },
                'could not read a finished run for its audit event'
            )
        }
    }

    /** The run as it is now, for a write known to be stored. */
    const recorded = async (c: Context, ready: Ready) => {
        try {
            const run = await store.getRunDetail(ready.run.id)
            if (run) return answer(c, { run, checklist: ready.checklist })
        } catch (error) {
            log?.error(
                { runId: ready.run.id, errorName: className(error) },
                'could not read a run after a write on it'
            )
        }
        return retry(
            c,
            'run.work_recorded',
            said('run.work_recorded', {
                title: 'Recorded, run not read',
                detail: 'What you sent is recorded. Send it again to see the run.'
            })
        )
    }

    /** Judge and write for one request, at most MAX_ATTEMPTS times. */
    const settle = async (
        c: Context,
        first: OrgAccess,
        runId: string,
        request: RunWorkRequest,
        commit: Commit,
        onDone?: (access: OrgAccess, done: Extract<RunWorkEvaluation, { kind: 'done' }>) => Promise<void>
    ) => {
        let access = first
        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
            let judged: RunWorkEvaluation
            try {
                // Someone who lost access since the last attempt learns nothing more about the run.
                if (attempt > 0) {
                    const renewed = await recheckAccess(c, auth, first, workSessionChanged)
                    if (!renewed.ok) return renewed.response
                    access = renewed.access
                }
                judged = await evaluateRunWork(store, access, runId, request)
            } catch (error) {
                log?.error(
                    { runId, errorName: className(error) },
                    'could not read the evidence for work on a run'
                )
                return retry(
                    c,
                    'run.snapshot_unavailable',
                    said('run.snapshot_unavailable.work', {
                        title: 'Could not check the run',
                        detail: 'This request recorded nothing. Send it again.'
                    })
                )
            }
            if (judged.kind === 'refused') return problem(c, judged.problem)
            if (judged.kind === 'done') {
                await onDone?.(access, judged)
                return answer(c, judged)
            }
            if (judged.kind === 'moved') continue
            try {
                if (await commit(access.orgId, judged)) return recorded(c, judged)
            } catch (error) {
                if (error instanceof RunIdUnusableError) {
                    log?.error(
                        { runId },
                        'cannot record work on a run: an account id is not as Grant writes ids'
                    )
                    const meanwhile =
                        'Meanwhile someone else who may work on the run can send this, and the run also ends at its time limit.'
                    return problem(c, unusableId('run.unusable_id.work', meanwhile))
                }
                // run.busy rolled back completely. Anything else may have been written; sending it again is
                // safe, as a tick that is stored changes nothing and a finished run is answered as it is.
                if ((error as { code?: unknown }).code !== 'run.busy') {
                    log?.error(
                        { runId, code: commitCode(error), errorName: className(error) },
                        'a write on a run failed with an unknown outcome'
                    )
                    return retry(
                        c,
                        'run.write_unconfirmed',
                        said('run.work_unconfirmed', {
                            title: 'Could not confirm the write',
                            detail: 'It may or may not be recorded. Send it again to find out; it is never recorded twice.'
                        })
                    )
                }
            }
        }
        log?.error({ runId }, 'gave up on work on a run after repeated contention or changes')
        const skewed = await clockSkewAnswer(c, store, access.session)
        if (skewed) return skewed
        return retry(
            c,
            'run.busy',
            said('run.busy.work', {
                title: 'The run is busy',
                detail: 'This request recorded nothing, because the run kept changing, or the database is busy. Send it again.'
            })
        )
    }

    /** Who is asking, how often, and no more of a body than any of these routes takes. */
    const limit = bodyLimit({
        maxSize: 64 * 1024,
        onError: (c) =>
            problem(c, {
                status: 413,
                code: 'request.too_large',
                title: 'Body too large',
                detail: 'Send no more than 64 KB.'
            })
    })
    async function asked<T>(
        c: Context,
        schema: z.ZodType<T>,
        send: string,
        then: (access: OrgAccess, runId: string, body: T) => Promise<Response>
    ): Promise<Response> {
        const allowed = await orgAccess(c, auth)
        if (!allowed.ok) return allowed.response
        if (!rate.take(allowed.access.session.user.id))
            return problem(
                c,
                {
                    status: 429,
                    code: 'rate_limited',
                    ...said('rate_limited.run_work', {
                        title: 'Too many changes to runs',
                        detail: 'You can send up to 120 changes to running runs per minute. Wait a minute, then retry.'
                    })
                },
                { 'retry-after': '60' }
            )
        const judged = async () => {
            const body = await readBody(c, schema)
            if (!body.ok)
                return problem(c, {
                    status: 422,
                    code: 'validation.failed',
                    title: 'Invalid request',
                    detail: send,
                    errors: body.issues
                })
            const runId = cursorUuid(c.req.param('runId'))
            return runId ? then(allowed.access, runId, body.value) : problem(c, runNotFound)
        }
        let response: Response | undefined
        const tooLarge = await limit(c, async () => {
            response = await judged()
        })

        return tooLarge ?? (response as Response)
    }

    app.post('/:runId/checklist', describe(api.checklist, tickBody))
    app.post('/:runId/checklist', (c) =>
        asked(c, tickBody, 'Send {"itemId": "…", "checked": true or false}.', (access, runId, tick) =>
            settle(c, access, runId, { kind: 'tick', ...tick }, async (orgId, { evidence }) => {
                const written = await store.commitChecklistTick({ orgId }, { ...evidence, ...tick })
                return written !== 'stale'
            })
        )
    )

    app.post('/:runId/finish', describe(api.finish, finishBody))
    app.post('/:runId/finish', async (c, next) => {
        const token = BEARER.exec(c.req.header('authorization') ?? '')?.[1]
        const session = signedIn(c.req.header('cookie'))
        if (session && token?.startsWith(RUN_TOKEN_PREFIX)) return problem(c, bothCredentials)
        // The run callbacks answer a token. A request with no credential at all is one that is not signed in.
        if (!session && callbacks && c.req.header('authorization') !== undefined) return next()

        const send = `Send {"status": "succeeded" or "failed"}, with an optional "note" of 1 to ${MAX_NOTE_LENGTH} characters.`
        return asked(c, finishBody, send, (access, runId, { status, note }) =>
            settle(
                c,
                access,
                runId,
                { kind: 'finish', to: status },
                async (orgId, { run, evidence }) => {
                    // Hiding a credential can lengthen a note past what the store takes, which it
                    // would refuse for ever. So it is cut again once they are hidden.
                    const storedNote = note === undefined ? null : storedText(note, MAX_NOTE_LENGTH)
                    const written = await store.commitRunFinish(
                        { orgId },
                        { ...evidence, runVersion: run.version, to: status, note: storedNote }
                    )
                    if (written && onEvent) {
                        try {
                            const event = await runAuditEvent(store, {
                                type: 'run.finished',
                                orgId,
                                actor: `user:${access.session.user.id}`,
                                runId,
                                ...(storedNote !== null && { reason: storedNote }),
                                ...callerOf(c, clientIp)
                            })
                            if (event) onEvent(event)
                        } catch (error) {
                            log?.error(
                                { runId, errorName: error instanceof Error ? error.name : typeof error },
                                'could not read a run for its audit event'
                            )
                        }
                    }
                    return written
                },
                (who, { run }) => finishedAudit(c, who, run.id, status)
            )
        )
    })

    return app
}
