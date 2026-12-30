// SPDX-License-Identifier: Apache-2.0
// `GET /api/v1/events`: what changed, told to a signed-in person as it happens (09 §10). The hub decides what
// each stream hears; this writes it as server-sent events and notices a reader that is gone or does not read.

import type { HttpBindings } from '@hono/node-server'
import { type Context, Hono } from 'hono'
import type { z } from 'zod'
import { describe } from './api-docs.ts'
import { type LiveHub, type LiveStream, STREAMS_PER_PERSON } from './live-hub.ts'
import * as api from './live-routes.docs.ts'
import { type OrgAuth, orgAccess } from './org-access.ts'
import { problem } from './problem.ts'

export interface LiveRouteOptions {
    auth: OrgAuth
    hub: LiveHub
    /** The name of the cookie a sign-in comes with. */
    sessionCookie: string
}

/** Sent when there is nothing to say, so that no proxy takes the connection for dead. */
export const HEARTBEAT_MS = 15_000
/** A reader that has not taken what was written for this long is dropped. */
export const STALL_MS = 30_000
/**
 * Opens under way at once in one process. Each asks the database about a dozen times before its stream stands,
 * and after a restart all tabs come together: past this they are sent away, so that people's own requests do
 * not wait behind them.
 */
export const OPENS_AT_ONCE = 100
/**
 * Of those, for one sign-in: past this, one person could keep every place full. A tab holds a stream only
 * while it is on screen, so few of one person's ever come at once.
 */
export const OPENS_PER_SESSION = 4
/** The seconds a tab sent away is told to wait, each answer the next one, so that they spread as they return. */
const AGAIN_IN = [2, 3, 4, 5] as const

const encoder = new TextEncoder()
const message = (data: z.infer<typeof api.liveEvent>) => `data: ${JSON.stringify(data)}\n\n`

const HEADERS = {
    'content-type': 'text/event-stream',
    'cache-control': 'no-store',
    // nginx, and what reads its header, would otherwise hold the events back.
    'x-accel-buffering': 'no',
    // A server that stops does not wait for a connection kept for a next request.
    connection: 'close'
}

/**
 * The sign-in a request comes with, as far as it can be told without asking anyone: the token of its session
 * cookie, read as sign-in reads it (the first of that name, unquoted and decoded, its signature left off).
 */
function sessionOf(cookies: string, name: string) {
    const pair = cookies
        .split(';')
        .find((each) => each.includes('=') && each.slice(0, each.indexOf('=')).trim() === name)
    if (!pair) return undefined
    let value = pair.slice(pair.indexOf('=') + 1).trim()
    if (value.startsWith('"')) value = value.slice(1, -1)
    try {
        value = decodeURIComponent(value)
    } catch {
        // Not encoded as it says: taken as it came.
    }
    const signature = value.lastIndexOf('.')

    return signature > 0 ? value.slice(0, signature) : value
}

/** The body of one stream. `cut` drops the connection, for a response that cannot be finished. */
export function streamBody(stream: LiveStream, cut: () => void) {
    /** Set while something written has not been taken. */
    let waiting: NodeJS.Timeout | undefined
    let greeted = false
    const taken = () => {
        clearTimeout(waiting)
        waiting = undefined
    }
    stream.closed.addEventListener('abort', () => {
        if (!waiting) return
        taken()
        cut()
    })

    return new ReadableStream<Uint8Array>(
        {
            async pull(controller) {
                taken()
                let text = message({ kind: 'hello' })

                if (greeted) {
                    const events = await stream.next(HEARTBEAT_MS)
                    if (events === null) return controller.close()
                    text = events.length > 0 ? events.map(message).join('') : ': ping\n\n'
                }

                greeted = true
                controller.enqueue(encoder.encode(text))
                waiting = setTimeout(() => stream.close(), STALL_MS)
            },
            cancel() {
                taken()
                stream.close()
            }
        },
        // Pulled only when asked for more, which says the last was taken.
        { highWaterMark: 0 }
    )
}

const REFUSALS = {
    per_person: `You have ${STREAMS_PER_PERSON} live connections open already, one for each tab on screen. Close some tabs: this one asks for changes every few seconds meanwhile.`,
    per_process:
        'This server holds as many live connections as it may (GRANT_SSE_MAX_CONNECTIONS). Pages ask for changes every few seconds meanwhile.'
}

export function liveRoutes({ auth, hub, sessionCookie }: LiveRouteOptions): Hono {
    const app = new Hono()
    let opening = 0
    let sentAway = 0
    const openingOf = new Map<string, number>()

    const sendAway = (c: Context, why: string) =>
        problem(
            c,
            {
                status: 503,
                code: 'events.unavailable',
                title: 'No live updates just now',
                detail: `${why} Pages ask for changes every few seconds meanwhile, and try again.`
            },
            { 'retry-after': String(AGAIN_IN[sentAway++ % AGAIN_IN.length]) }
        )

    app.get('/', describe(api.events))
    app.get('/', async (c) => {
        // A page on a sibling domain is sent the cookie too: with an `<img>` it could use up someone's streams.
        const from = c.req.header('sec-fetch-site')
        if (from && from !== 'same-origin' && from !== 'none') {
            return problem(c, {
                status: 403,
                code: 'auth.forbidden',
                title: 'Asked from another site',
                detail: 'Live updates are given to the dashboard of this server only. Open it at the address of this server.'
            })
        }

        // Counted before who is there is asked: that asking is what there is too much of.
        const session = sessionOf(c.req.header('cookie') ?? '', sessionCookie)
        const theirs = session === undefined ? 0 : (openingOf.get(session) ?? 0)
        if (theirs >= OPENS_PER_SESSION) {
            return sendAway(c, 'This server is opening as many live connections for you as it does at once.')
        }
        if (opening >= OPENS_AT_ONCE) {
            return sendAway(c, 'This server is opening as many live connections as it can at once.')
        }
        opening++
        if (session !== undefined) openingOf.set(session, theirs + 1)
        try {
            return await openStream(c)
        } finally {
            // The stream stands, or was refused.
            opening--
            if (session !== undefined) {
                const left = (openingOf.get(session) as number) - 1
                if (left > 0) openingOf.set(session, left)
                else openingOf.delete(session)
            }
        }
    })

    /** Asks who is there and opens their stream, or says why there is none. */
    async function openStream(c: Context) {
        const access = await orgAccess(c, auth)
        if (!access.ok) return access.response

        // Hono answers HEAD from here and drops the body: a stream opened for it would never be closed.
        if (c.req.raw.method === 'HEAD') return c.body(null, 200, HEADERS)

        const { session, orgId, orgRole } = access.access
        const stream = hub.open({
            userId: session.user.id,
            orgId,
            orgRole,
            activeOrganizationId: session.session.activeOrganizationId ?? null,
            headers: new Headers(c.req.raw.headers)
        })

        if (stream === 'deaf') {
            return problem(
                c,
                {
                    status: 503,
                    code: 'events.unavailable',
                    title: 'No live updates just now',
                    detail: 'This server cannot hear what changes just now. Pages ask for changes every few seconds meanwhile.'
                },
                { 'retry-after': '5' }
            )
        }

        if (typeof stream === 'string') {
            return problem(
                c,
                {
                    status: 429,
                    code: 'rate_limited',
                    title: 'Too many live connections',
                    detail: REFUSALS[stream]
                },
                { 'retry-after': '60' }
            )
        }

        const { outgoing } = (c.env ?? {}) as Partial<HttpBindings>

        return c.body(
            streamBody(stream, () => outgoing?.destroy()),
            200,
            HEADERS
        )
    }

    return app
}
