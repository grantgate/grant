// SPDX-License-Identifier: Apache-2.0
// Endpoints a workflow calls with its run token (.plan/09 §7.5, 12 §9). The token is checked before the
// body is read; the body is then validated strictly and capped in size.

import {
    type AuthenticatedRun,
    appendRunEventByCallback,
    authenticateRunToken,
    CALLBACK_STATUSES,
    type CallbackPorts,
    type CallbackResult,
    finishRunByCallback
} from '@grantgate/core'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { problem } from './problem.ts'

export const MAX_NOTE_LENGTH = 4000
export const MAX_LINKS = 10
export const MAX_LINK_LABEL = 100
export const MAX_LINK_URL = 2000

/**
 * Notes and links only, so the limit is derived from the schema: every character of the largest valid
 * body at its longest JSON form (6 bytes, a \uXXXX escape), plus room for keys and punctuation. Lengths
 * are checked before trimming, so a body the schema accepts, sent as compact JSON (as the SDK and CLI
 * do), is never refused for its size; padding between JSON tokens is the only thing that can push it over.
 */
export const CALLBACK_BODY_LIMIT = 6 * (MAX_NOTE_LENGTH + MAX_LINKS * (MAX_LINK_LABEL + MAX_LINK_URL)) + 1024

const link = z.strictObject({
    // max before trim: the limit is on what was sent, which is what the body limit is sized for.
    label: z.string().max(MAX_LINK_LABEL).trim().min(1),
    url: z.url({ protocol: /^https?$/ }).max(MAX_LINK_URL)
})
const details = {
    note: z.string().max(MAX_NOTE_LENGTH).optional(),
    links: z.array(link).max(MAX_LINKS).optional()
}
const finishBody = z.strictObject({ status: z.enum(CALLBACK_STATUSES), ...details })
const eventBody = z
    .strictObject(details)
    .refine((body) => body.note !== undefined || body.links !== undefined, {
        message: 'Send a note, links or both.'
    })

// The scheme name is case-insensitive (RFC 9110 §11.1).
const BEARER = /^Bearer +(\S+)$/i

const unauthenticated = (c: Context, detail: string) =>
    problem(
        c,
        { status: 401, code: 'auth.unauthenticated', title: 'Run token required', detail },
        { 'www-authenticate': 'Bearer' }
    )

function answer(c: Context, result: CallbackResult) {
    if (result.ok) {
        const { id, number, status } = result.run

        return c.json({ run: { id, number, status } })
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
                    title: 'Run is changing, try again',
                    detail: result.detail
                },
                { 'retry-after': '1' }
            )
        default:
            return problem(c, {
                status: 409,
                code: result.code,
                title: 'Run already finished',
                detail: result.detail
            })
    }
}

async function readBody<T>(c: Context, schema: z.ZodType<T>) {
    let raw: unknown

    try {
        raw = await c.req.json()
    } catch {
        return {
            ok: false as const,
            issues: [{ pointer: '', code: 'invalid_json', message: 'Send a JSON body.' }]
        }
    }

    const parsed = schema.safeParse(raw)

    return parsed.success
        ? { ok: true as const, value: parsed.data }
        : {
              ok: false as const,
              issues: parsed.error.issues.map((issue) => ({
                  pointer: issue.path.map((segment) => `/${String(segment)}`).join(''),
                  code: issue.code,
                  message: issue.message
              }))
          }
}

export function runCallbackRoutes(ports: CallbackPorts): Hono<{ Variables: { run: AuthenticatedRun } }> {
    const app = new Hono<{ Variables: { run: AuthenticatedRun } }>()

    // The token decides everything else, so it is checked first, before the body is read at all.
    app.use('/:runId/*', async (c, next) => {
        const token = BEARER.exec(c.req.header('authorization') ?? '')?.[1]

        if (!token) {
            return unauthenticated(c, 'Send the run token as "Authorization: Bearer grant_run_…".')
        }

        const auth = await authenticateRunToken(ports, c.req.param('runId') as string, token)

        if (!auth.ok) {
            return answer(c, auth)
        }

        c.set('run', auth.run)
        await next()
    })

    app.use(
        '/:runId/*',
        bodyLimit({
            maxSize: CALLBACK_BODY_LIMIT,
            onError: (c) =>
                problem(c, {
                    status: 413,
                    code: 'request.too_large',
                    title: 'Body too large',
                    detail: `A callback body may be at most ${Math.floor(CALLBACK_BODY_LIMIT / 1024)} KB.`
                })
        })
    )

    const invalid = (c: Context, errors: unknown) =>
        problem(c, {
            status: 422,
            code: 'validation.failed',
            title: 'Invalid callback body',
            detail: 'Fix the fields listed in errors and send it again.',
            errors
        })

    app.post('/:runId/finish', async (c) => {
        const body = await readBody(c, finishBody)

        return body.ok
            ? answer(c, await finishRunByCallback(ports, c.get('run'), body.value))
            : invalid(c, body.issues)
    })

    app.post('/:runId/events', async (c) => {
        const body = await readBody(c, eventBody)

        return body.ok
            ? answer(c, await appendRunEventByCallback(ports, c.get('run'), body.value))
            : invalid(c, body.issues)
    })

    return app
}
