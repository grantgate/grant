// SPDX-License-Identifier: Apache-2.0
// First-run setup over HTTP (.plan/12 §3.1, D-12.24). The setup token comes as a Bearer header and is checked
// before anything else; finishing setup also needs the session of the person who signed in.

import { type Auth, actsForAnother } from '@grantgate/auth'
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
import { describe } from './api-docs.ts'
import { readBody } from './body.ts'
import { type Caller, type ClientIp, callerOf } from './client-ip.ts'
import { errorFields } from './error-text.ts'
import { passHeaders } from './headers.ts'
import { sessionChanged } from './org-access.ts'
import { problem } from './problem.ts'
import { type RateLimit, rateLimit } from './rate-limit.ts'
import * as api from './setup.docs.ts'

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

/** Setup finished: whose first organization it was, and who finished it. */
export type SetupCompletedEvent = { userId: string; organizationId: string } & Caller

export interface SetupRouteOptions {
    ports: SetupPorts & { ids: IdGenerator }
    auth: Pick<Auth, 'getSession' | 'passkeyCount' | 'setActiveOrganization'>
    /** GRANT_AUTH_PASSKEY: setup asks for a passkey first (D-12.24). */
    passkey: boolean
    clientIp: ClientIp
    limit?: RateLimit
    /** Where `setup.completed` goes for the audit log. */
    onCompleted?: (event: SetupCompletedEvent) => void
    /** Setup completed, but the new organization could not be made the session's active one. */
    onActivationFailed?: (failure: ReturnType<typeof errorFields>) => void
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

    const signInFirst = (c: Context) =>
        problem(c, {
            status: 401,
            code: 'auth.unauthenticated',
            title: 'Sign in first',
            detail: 'Sign in, then finish setup: the person who signs in becomes the instance admin.'
        })
    const tokenOf = (c: Context) => BEARER.exec(c.req.header('authorization') ?? '')?.[1]
    const missingToken = (c: Context) =>
        fail(c, {
            code: 'setup.invalid_token',
            status: 401,
            message: 'Send the setup token as "Authorization: Bearer grant_setup_…".',
            hint: 'Open the setup URL from the server log.'
        })

    app.get('/', describe(api.setupState))
    app.get('/', async (c) => {
        const token = tokenOf(c)

        if (!token) {
            return missingToken(c)
        }

        const checked = await checkSetupToken(options.ports, token)

        if (!checked.ok) return fail(c, checked.error)

        return c.json({ expiresAt: checked.expiresAt.toISOString() } satisfies z.infer<typeof api.open>)
    })

    app.post('/', describe(api.completeSetup, body))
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

            // The token is verified before anything else, the body included (13: verify before reading).
            const checked = await checkSetupToken(options.ports, token)

            if (!checked.ok) {
                return fail(c, checked.error)
            }

            const { session, headers } = await options.auth.getSession(c.req.raw.headers)
            passHeaders(c, headers)

            if (!session) {
                return signInFirst(c)
            }

            // Whoever makes the first organization stays its owner: not someone who signed in since the page
            // said who it would be.
            if (actsForAnother(c.req.raw.headers, session.user.id)) return sessionChanged(c)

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

            const passkeys = options.passkey ? await options.auth.passkeyCount(c.req.raw.headers) : 1

            // Signed out in another tab since the session was read.
            if (passkeys === null) {
                return signInFirst(c)
            }

            const result = await completeSetup(options.ports, {
                token,
                userId: session.user.id,
                passkeyMissing: passkeys === 0,
                organization: parsed.value.organization
            })

            if (!result.ok) {
                return fail(c, result.error)
            }

            options.onCompleted?.({
                userId: session.user.id,
                organizationId: result.organizationId,
                ...callerOf(c, options.clientIp)
            })

            // Setup is done whatever happens here: the dashboard works without an active organization.
            try {
                const activated = await options.auth.setActiveOrganization(
                    c.req.raw.headers,
                    result.organizationId
                )

                if (activated) {
                    passHeaders(c, activated)
                }
            } catch (error) {
                options.onActivationFailed?.(errorFields(error))
            }

            const answer: z.infer<typeof api.completed> = { organization: { id: result.organizationId } }

            return c.json(answer, 201)
        }
    )

    return app
}
