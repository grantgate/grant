// SPDX-License-Identifier: Apache-2.0
// Headers Better Auth returns with a session (a refreshed cookie, or the removal of every session cookie)
// carried onto Grant's response. Each Set-Cookie is its own header: copying them into a plain object would
// keep only the last one.

import type { Context } from 'hono'

export function passHeaders(c: Context, headers: Headers) {
    for (const [name, value] of headers) {
        if (name.toLowerCase() !== 'set-cookie') {
            c.header(name, value)
        }
    }

    for (const cookie of headers.getSetCookie()) {
        c.header('set-cookie', cookie, { append: true })
    }
}
