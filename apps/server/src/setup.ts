// SPDX-License-Identifier: Apache-2.0
// First-run setup over HTTP (.plan/12 §3.1, D-12.24). The setup token comes as a Bearer header and is checked
// before anything else; finishing setup also needs the session of the person who signed in.

import type { Auth } from '@grantgate/auth'
import {
    checkSetupToken,
    completeSetup,
    type IdGenerator,
    type SetupError,
    type SetupPorts
} from '@grantgate/core'
import { type Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { readBody } from './body.ts'
import type { ClientIp } from './client-ip.ts'
import { problem } from './problem.ts'
import { type RateLimit, rateLimit } from './rate-limit.ts'

const BEARER = /^Bearer +(\S+)$/i

/** 5 per minute per address (09 §17). */
export const SETUP_RATE = { max: 5, windowMs: 60_000 } as const

const TITLES: Record<SetupError['code'], string> = {
    'setup.completed': 'Already set up',
    'setup.invalid_token': 'Setup token not valid',
    'setup.invalid_organization': 'Organization not valid',
    'setup.passkey_required': 'Passkey required',
    'setup.slug_taken': 'URL name taken'
}

export interface SetupRouteOptions {
    ports: SetupPorts & { ids: IdGenerator }
    auth: Pick<Auth, 'getSession' | 'passkeyCount'>
    /** GRANT_AUTH_PASSKEY: setup asks for a passkey first (D-12.24). */
    passkey: boolean
    clientIp: ClientIp
    limit?: RateLimit
    /** Where `setup.completed` goes until the audit log exists (D-12.24). */
    onCompleted?: (event: { userId: string; organizationId: string }) => void
}

const fail = (c: Context, error: SetupError, headers: Record<string, string> = {}) =>
    problem(
        c,
        {
            status: error.status,
            code: error.code,
            title: TITLES[error.code],
            detail: error.message,
            ...(error.hint && { hint: error.hint }),
            ...(error.details !== undefined && { details: error.details })
        },
        error.status === 401 ? { 'www-authenticate': 'Bearer', ...headers } : headers
    )

const body = z.strictObject({
    organization: z.strictObject({ name: z.string().max(1000), slug: z.string().max(1000) })
})

export function setupRoutes(options: SetupRouteOptions): Hono {
    const app = new Hono()
    const limit = options.limit ?? rateLimit({ ...SETUP_RATE, clock: options.ports.clock })

    // Guessing tokens is slow: every request counts, before the token is looked at.
    app.use('*', async (c, next) => {
        if (!limit.take(options.clientIp(c) ?? 'unknown')) {
            return problem(
                c,
                {
                    status: 429,
                    code: 'rate_limited',
                    title: 'Too many requests',
                    detail: 'Wait a minute, then try again.'
                },
                { 'retry-after': '60' }
            )
        }

        await next()
    })

    const tokenOf = (c: Context) => BEARER.exec(c.req.header('authorization') ?? '')?.[1]
    const missingToken = (c: Context) =>
        fail(c, {
            code: 'setup.invalid_token',
            status: 401,
            message: 'Send the setup token as "Authorization: Bearer grant_setup_…".',
            hint: 'Open the setup URL from the server log.'
        })

    app.get('/', async (c) => {
        const token = tokenOf(c)

        if (!token) {
            return missingToken(c)
        }

        const checked = await checkSetupToken(options.ports, token)

        return checked.ok ? c.json({ expiresAt: checked.expiresAt.toISOString() }) : fail(c, checked.error)
    })

    app.post(
        '/',
        bodyLimit({
            maxSize: 8 * 1024,
            onError: (c) =>
                problem(c, {
                    status: 413,
                    code: 'request.too_large',
                    title: 'Body too large',
                    detail: 'A setup body may be at most 8 KB.'
                })
        }),
        async (c) => {
            const token = tokenOf(c)

            if (!token) {
                return missingToken(c)
            }

            const { session, headers } = await options.auth.getSession(c.req.raw.headers)
            const refreshed = Object.fromEntries(headers.entries())

            if (!session) {
                const checked = await checkSetupToken(options.ports, token)

                // A bad token says so first; a good one needs someone signed in to own the organization.
                return checked.ok
                    ? problem(c, {
                          status: 401,
                          code: 'auth.unauthenticated',
                          title: 'Sign in first',
                          detail: 'Sign in, then finish setup: the person who signs in becomes the instance admin.'
                      })
                    : fail(c, checked.error)
            }

            const parsed = await readBody(c, body)

            if (!parsed.ok) {
                return problem(c, {
                    status: 422,
                    code: 'validation.failed',
                    title: 'Invalid setup body',
                    detail: 'Send {"organization": {"name": "…", "slug": "…"}}.',
                    errors: parsed.issues
                })
            }

            const passkeyMissing =
                options.passkey && (await options.auth.passkeyCount(c.req.raw.headers)) === 0
            const result = await completeSetup(options.ports, {
                token,
                userId: session.user.id,
                passkeyMissing,
                organization: parsed.value.organization
            })

            if (!result.ok) {
                return fail(c, result.error, refreshed)
            }

            options.onCompleted?.({ userId: session.user.id, organizationId: result.organizationId })
            return c.json({ organization: { id: result.organizationId } }, 201, refreshed)
        }
    )

    return app
}
