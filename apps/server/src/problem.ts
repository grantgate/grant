// SPDX-License-Identifier: Apache-2.0
// RFC 9457 problem details, the shape of every API error (.plan/09 §14).

import type { Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'

export interface Problem {
    status: ContentfulStatusCode
    code: string
    title: string
    detail: string
    [extension: string]: unknown
}

/** The dashboard's confirm page and its API hold a chat link in the path (08 §10.2). */
const LINK_PATH = /^(\/api\/v1\/links|\/l)\/.*/s

export function problem(c: Context, { status, code, title, detail, ...extensions }: Problem, headers = {}) {
    return c.body(
        JSON.stringify({
            type: `https://docs.grantgate.dev/errors/${code}`,
            title,
            status,
            detail,
            // Every problem, whoever answers it: a path that holds a link is named without it.
            instance: c.req.path.replace(LINK_PATH, '$1'),
            code,
            ...extensions
        }),
        status,
        { 'content-type': 'application/problem+json', ...headers }
    )
}
