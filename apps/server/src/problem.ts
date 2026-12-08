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

export function problem(c: Context, { status, code, title, detail, ...extensions }: Problem, headers = {}) {
    return c.body(
        JSON.stringify({
            type: `https://docs.grantgate.dev/errors/${code}`,
            title,
            status,
            detail,
            instance: c.req.path,
            code,
            ...extensions
        }),
        status,
        { 'content-type': 'application/problem+json', ...headers }
    )
}
