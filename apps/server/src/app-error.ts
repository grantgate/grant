// SPDX-License-Identifier: Apache-2.0
// The app-wide answer to a failure that no route handled (09 §14). An error's message, stack and cause can
// quote a query and its bound values, so none of them is returned or logged: only errorFields is.

import { type IdGenerator, uuidv7Generator } from '@grantgate/core'
import { said } from '@grantgate/words'
import type { Context, ErrorHandler } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { routePath } from 'hono/route'
import { errorFields } from './error-text.ts'
import { problem } from './problem.ts'

export interface ErrorLog {
    error(fields: object, message: string): void
}

export const consoleLog: ErrorLog = {
    error: (fields, message) => console.error(JSON.stringify({ ...fields, msg: message }))
}

/** What described the body or the caching of an answer that the problem replaces. */
const REPLACED_HEADERS = [
    'accept-ranges',
    'content-disposition',
    'content-encoding',
    'content-language',
    'content-length',
    'content-location',
    'content-range',
    'etag',
    'expires',
    'last-modified'
]

/** The answer an HTTPException was thrown with, unless it must not or cannot be sent. */
function thrownAnswer(c: Context, error: unknown) {
    try {
        if (!(error instanceof HTTPException)) return undefined
        const { res, status } = error
        // Without its own response the answer is the message, which can quote anything.
        if (!res && status >= 500) return undefined
        // This throws for a response sent once already, whose body has been read.
        const response = error.getResponse()
        return { status, response: c.newResponse(response.body, response) }
    } catch {
        return undefined
    }
}

function report(log: ErrorLog, c: Context, error: unknown, requestId: string) {
    const fields = {
        requestId,
        method: c.req.method,
        // The pattern as registered: a raw path or query can hold tokens and ids.
        route: routePath(c),
        ...errorFields(error)
    }

    try {
        log.error(fields, 'a request failed without being handled')
    } catch {
        // Fixed text: whatever made the logger fail may quote what it was given.
        console.error('Grant could not log a failed request. Check the log destination.')
    }
}

function internal(c: Context, requestId: string) {
    const response = problem(
        c,
        {
            status: 500,
            code: 'internal',
            ...said('internal', {
                params: { requestId },
                title: 'Could not complete the request',
                detail: `Something went wrong on the server. If this request makes a change, it may or may not have been saved, so check before sending it again. If this keeps happening, give your administrator the request id ${requestId}.`
            }),
            requestId
        },
        { 'x-request-id': requestId, 'cache-control': 'no-store' }
    )

    for (const name of REPLACED_HEADERS) {
        response.headers.delete(name)
    }
    // Hono would copy the headers of an answer already made back over this one.
    c.res = undefined

    return response
}

export function appErrorHandler(log = consoleLog, ids: IdGenerator = uuidv7Generator()): ErrorHandler {
    return (error, c) => {
        const thrown = thrownAnswer(c, error)

        if (thrown && thrown.status < 500) return thrown.response

        const requestId = ids.next()
        report(log, c, error, requestId)

        if (!thrown) return internal(c, requestId)

        thrown.response.headers.set('x-request-id', requestId)
        return thrown.response
    }
}
