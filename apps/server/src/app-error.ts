// SPDX-License-Identifier: Apache-2.0
// The app-wide answer to a failure that no route handled (09 §14). An error's message, stack and cause can
// quote a query and its bound values, so none of them is returned or logged: only class names and codes of
// a known shape are.

import { type IdGenerator, uuidv7Generator } from '@grantgate/core'
import { sqliteCode, sqlState } from '@grantgate/db'
import type { Context, ErrorHandler } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { routePath } from 'hono/route'
import { problem } from './problem.ts'

export interface ErrorLog {
    error(fields: object, message: string): void
}

const consoleLog: ErrorLog = {
    error: (fields, message) => console.error(JSON.stringify({ ...fields, msg: message }))
}

const CLASS_NAME = /^[A-Za-z_$][\w$]{0,63}$/

/** Node's codes for a connection that failed, which tell a database that is down from a bad query. */
const CONNECTION_CODES: ReadonlySet<unknown> = new Set([
    'EADDRNOTAVAIL',
    'EAI_AGAIN',
    'ECONNABORTED',
    'ECONNREFUSED',
    'ECONNRESET',
    'EHOSTDOWN',
    'EHOSTUNREACH',
    'ENETDOWN',
    'ENETUNREACH',
    'ENOTFOUND',
    'EPIPE',
    'ETIMEDOUT'
])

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

/** A property of a thrown value, whose getter or proxy may itself throw. */
function read(value: unknown, key: string): unknown {
    try {
        return (value as Record<string, unknown>)[key]
    } catch {
        return undefined
    }
}

function className(value: unknown): string | undefined {
    if (typeof value !== 'object' || value === null) return undefined
    try {
        // From the prototype: a `constructor` property of the value itself is data, not its class.
        const name: unknown = Object.getPrototypeOf(value)?.constructor?.name
        return typeof name === 'string' && CLASS_NAME.test(name) ? name : undefined
    } catch {
        return undefined
    }
}

const knownCode = (code: unknown) =>
    sqliteCode({ code }) ?? sqlState({ code }) ?? (CONNECTION_CODES.has(code) ? (code as string) : undefined)

/** The first code of a known shape down the causes: Better Auth wraps a query error in one of its own. */
const codeIn = (error: unknown, depth = 3): string | undefined =>
    depth === 0 ? undefined : (knownCode(read(error, 'code')) ?? codeIn(read(error, 'cause'), depth - 1))

/** All that may be logged of a thrown value: class names and a database or connection error code. */
export function errorFields(error: unknown) {
    const cause = read(error, 'cause')

    return { errorName: className(error), causeName: className(cause), code: codeIn(error) }
}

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
            title: 'Could not complete the request',
            detail: `Something went wrong on the server. If this request makes a change, it may or may not have been saved, so check before sending it again. If this keeps happening, give your administrator the request id ${requestId}.`,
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
