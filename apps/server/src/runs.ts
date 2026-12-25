// SPDX-License-Identifier: Apache-2.0
// Endpoints a workflow calls with its run token (.plan/09 §7.5, 12 §9). The token is checked before the
// body is read; the body is then validated strictly and capped in size. What one run may send, and how many
// refused tokens one address may get an answer to, is limited (09 §15.2).

import {
    type AuthenticatedRun,
    appendRunEventByCallback,
    authenticateRunToken,
    CALLBACK_STATUSES,
    type CallbackPorts,
    type CallbackResult,
    type Clock,
    finishRunByCallback,
    isStorableText
} from '@grantgate/core'
import { type Context, Hono, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { describe } from './api-docs.ts'
import { readBody } from './body.ts'
import type { ClientIp } from './client-ip.ts'
import { problem } from './problem.ts'
import { rateLimit } from './rate-limit.ts'
import * as api from './runs.docs.ts'

export const MAX_NOTE_LENGTH = 4000
export const MAX_LINKS = 10
export const MAX_LINK_LABEL = 100
export const MAX_LINK_URL = 2000

/**
 * What one run may send in a minute, counted apart for `finish` and `events`, so that a workflow that sends
 * many events can still say how its run ended.
 */
export const CALLBACKS_PER_MINUTE = 60

/** Refused tokens one address is told so about in a minute; past them it is answered 429. */
export const REFUSED_PER_MINUTE = 60

/**
 * Notes and links only, so the limit is derived from the schema: every character of the largest valid
 * body at its longest JSON form (6 bytes, a \uXXXX escape), plus room for keys and punctuation. Lengths
 * are checked before trimming, so a body the schema accepts, sent as compact JSON (as the SDK and CLI
 * do), is never refused for its size; padding between JSON tokens is the only thing that can push it over.
 */
export const CALLBACK_BODY_LIMIT = 6 * (MAX_NOTE_LENGTH + MAX_LINKS * (MAX_LINK_LABEL + MAX_LINK_URL)) + 1024

// No database stores NUL or unpaired surrogates in JSON. Name the field here, not as a failed write later.
const UNSTORED_TEXT = 'Use text without NUL or unpaired surrogate characters.'
const storable = <T extends z.ZodType<string>>(text: T) => text.refine(isStorableText, UNSTORED_TEXT)
/** The address a link of a run may have. */
export const linkUrl = storable(z.url({ protocol: /^https?$/ }).max(MAX_LINK_URL))
const link = z.strictObject({
    // max before trim: the limit is on what was sent, which is what the body limit is sized for.
    label: storable(z.string().max(MAX_LINK_LABEL)).trim().min(1),
    url: linkUrl
})
const details = {
    note: storable(z.string().max(MAX_NOTE_LENGTH)).optional(),
    links: z.array(link).max(MAX_LINKS).optional()
}
const finishBody = z.strictObject({ status: z.enum(CALLBACK_STATUSES), ...details })
const eventBody = z
    .strictObject(details)
    .refine((body) => body.note !== undefined || body.links !== undefined, {
        message: 'Send a note, links or both.'
    })

// The scheme name is case-insensitive (RFC 9110 §11.1).
export const BEARER = /^Bearer +(\S+)$/i

const unauthenticated = (c: Context, detail: string) =>
    problem(
        c,
        { status: 401, code: 'auth.unauthenticated', title: 'Run token required', detail },
        { 'www-authenticate': 'Bearer' }
    )

const tooMany = (c: Context, detail: string) =>
    problem(
        c,
        { status: 429, code: 'rate_limited', title: 'Too many requests', detail },
        { 'retry-after': '60' }
    )

function answer(c: Context, result: CallbackResult) {
    if (result.ok) {
        const { id, number, status } = result.run

        return c.json({ run: { id, number, status } } satisfies z.infer<typeof api.reported>)
    }

    switch (result.status) {
        case 401:
            return unauthenticated(c, result.detail)
        case 503:
            return problem(
                c,
                {
                    status: 503,
                    code: result.code,
                    title: 'Not confirmed, send it again',
                    detail: result.detail
                },
                { 'retry-after': '1' }
            )
        default:
            return problem(c, {
                status: 409,
                code: result.code,
                title: result.title ?? 'Run already closed',
                detail: result.detail
            })
    }
}

export function runCallbackRoutes(
    ports: CallbackPorts,
    { clock, clientIp }: { clock: Clock; clientIp: ClientIp }
): Hono<{ Variables: { run: AuthenticatedRun } }> {
    const app = new Hono<{ Variables: { run: AuthenticatedRun } }>()
    const perMinute = (max: number) => rateLimit({ max, windowMs: 60_000, clock })
    const refusals = perMinute(REFUSED_PER_MINUTE)

    /**
     * Counts a refused token against its address, and nothing else: whether a token of the right shape is
     * good is known only once its run is read, and behind one NAT or proxy a workflow with a good one shares
     * its address with whoever sends bad ones. So every token is checked, and past the limit only the refusal
     * changes. Its 429 has a code of its own: waiting does not make a refused token good.
     */
    const refused = (c: Context, told: () => Response) =>
        refusals.take(clientIp(c) ?? 'unknown')
            ? told()
            : problem(
                  c,
                  {
                      status: 429,
                      code: 'auth.too_many_refusals',
                      title: 'Run token refused',
                      detail: 'The run token was refused, and so were too many from this address in the last minute. Send the token in this run’s GRANT_CONTEXT.'
                  },
                  { 'retry-after': '60' }
              )

    // The token decides everything else, so it is checked first, before the body is read at all.
    const authenticated: MiddlewareHandler<{ Variables: { run: AuthenticatedRun } }> = async (c, next) => {
        const token = BEARER.exec(c.req.header('authorization') ?? '')?.[1]

        if (!token) {
            return refused(c, () =>
                unauthenticated(c, 'Send the run token as "Authorization: Bearer grant_run_…".')
            )
        }

        const auth = await authenticateRunToken(ports, c.req.param('runId') as string, token)

        if (!auth.ok) {
            return auth.status === 401 ? refused(c, () => answer(c, auth)) : answer(c, auth)
        }

        c.set('run', auth.run)
        await next()
    }

    const sized = bodyLimit({
        maxSize: CALLBACK_BODY_LIMIT,
        onError: (c) =>
            problem(c, {
                status: 413,
                code: 'request.too_large',
                title: 'Body too large',
                detail: `A callback body may be at most ${Math.floor(CALLBACK_BODY_LIMIT / 1024)} KB.`
            })
    })

    // The two paths a workflow calls, and nothing else under a run: a person who mistypes one of their own is
    // not asked for a run token.
    for (const [path, sent] of [
        ['finish', 'results'],
        ['events', 'events']
    ] as const) {
        const limit = perMinute(CALLBACKS_PER_MINUTE)

        app.use(
            `/:runId/${path}`,
            authenticated,
            // Counted by the run a good token names, and before the body is read.
            async (c, next) => {
                if (!limit.take(c.get('run').id)) {
                    return tooMany(
                        c,
                        `This run sent more than ${limit.max} ${sent} in a minute, and this one was not recorded. Wait a minute, then send it again.`
                    )
                }

                await next()
            },
            sized
        )
    }

    const invalid = (c: Context, errors: unknown) =>
        problem(c, {
            status: 422,
            code: 'validation.failed',
            title: 'Invalid callback body',
            detail: 'Fix the fields listed in errors and send it again.',
            errors
        })

    app.post('/:runId/finish', describe(api.finish, finishBody))
    app.post('/:runId/finish', async (c) => {
        const body = await readBody(c, finishBody)

        return body.ok
            ? answer(c, await finishRunByCallback(ports, c.get('run'), body.value))
            : invalid(c, body.issues)
    })

    app.post('/:runId/events', describe(api.events, eventBody))
    app.post('/:runId/events', async (c) => {
        const body = await readBody(c, eventBody)

        return body.ok
            ? answer(c, await appendRunEventByCallback(ports, c.get('run'), body.value))
            : invalid(c, body.issues)
    })

    return app
}
