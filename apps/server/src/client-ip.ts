// SPDX-License-Identifier: Apache-2.0
// The client's address, for rate limits and Better Auth (12 D-12.18): the socket's, or with GRANT_TRUST_PROXY
// set to N, the address the outermost of N trusted proxies saw. X-Forwarded-For is never read otherwise, so
// a client cannot pick its own address.

import { isIP } from 'node:net'
import { MAX_USER_AGENT } from '@grantgate/auth'
import { getConnInfo } from '@hono/node-server/conninfo'
import type { Context } from 'hono'

export { MAX_USER_AGENT }

export type ClientIp = (c: Context) => string | null

/** Who a request comes from, as the audit log keeps it: the address, and the client's user agent, cut. */
export interface Caller {
    ip: string | null
    userAgent: string | null
}

/** A caller from an address and the user agent the request carried, cut once. */
export const callerFrom = (ip: string | null, userAgent: string | null): Caller => ({
    ip,
    userAgent: userAgent === null ? null : userAgent.slice(0, MAX_USER_AGENT)
})

/** The caller of a request, from the configured address source and the User-Agent header alone. */
export const callerOf = (c: Context, clientIp: ClientIp): Caller =>
    callerFrom(clientIp(c), c.req.header('user-agent') ?? null)

/**
 * A bare address from an X-Forwarded-For entry. Some proxies add the client's port (`203.0.113.9:51234`,
 * `[2001:db8::1]:51234`); anything that is still not an IP address after that is not used.
 */
export function bareAddress(entry: string): string | null {
    const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(entry)
    const withPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(entry)
    const address = bracketed?.[1] ?? withPort?.[1] ?? entry

    return isIP(address) ? address : null
}

export function nodeClientIp(trustedProxies: number): ClientIp {
    return (c) => {
        let socket: string | null

        try {
            socket = getConnInfo(c).remote.address ?? null
        } catch {
            socket = null
        }

        if (trustedProxies === 0) {
            return socket
        }

        const forwarded = (c.req.header('x-forwarded-for') ?? '')
            .split(',')
            .map((part) => part.trim())
            .filter(Boolean)

        // Each proxy appends the address it received from; the last N entries came from trusted proxies.
        const entry = forwarded.at(-trustedProxies)

        return (entry && bareAddress(entry)) ?? socket
    }
}
