// SPDX-License-Identifier: Apache-2.0
// The client's address, for rate limits and Better Auth (12 D-12.18): the socket's, or with GRANT_TRUST_PROXY
// set to N, the address the outermost of N trusted proxies saw. X-Forwarded-For is never read otherwise, so
// a client cannot pick its own address.

import { getConnInfo } from '@hono/node-server/conninfo'
import type { Context } from 'hono'

export type ClientIp = (c: Context) => string | null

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
        return forwarded.at(-trustedProxies) ?? socket
    }
}
