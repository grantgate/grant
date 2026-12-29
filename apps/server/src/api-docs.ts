// SPDX-License-Identifier: Apache-2.0
// What a route says about itself in the OpenAPI document. Its description is registered on the route's own
// method and path, as a middleware that only passes the request on, and read back from `app.routes`.

import { VIEWER_HEADER } from '@grantgate/auth'
import type { MiddlewareHandler } from 'hono'
import { z } from 'zod'
import { DEFAULT_LIMIT, MAX_LIMIT } from './paging.ts'

/**
 * Who a route answers: `session` anyone signed in, `member` someone signed in and working in an organization,
 * `setup` the holder of the setup token, `setupSignedIn` that holder once signed in, `sharedSecret` whoever
 * sends an organization's shared secret inside the body, for which OpenAPI has no security scheme.
 */
export type Caller =
    | 'anyone'
    | 'session'
    | 'member'
    | 'ciToken'
    | 'runToken'
    | 'setup'
    | 'setupSignedIn'
    | 'sharedSecret'

/** A query parameter or a request header. */
export interface Parameter {
    name: string
    description: string
    required?: boolean
    schema?: Record<string, unknown>
}

/** For a route that changes something for whoever the session cookie names. */
export const VIEWER_PARAMETER: Parameter = {
    name: VIEWER_HEADER,
    description: 'The id of the person the request is made for; refused when someone else is signed in.'
}

/** Statuses a route refuses with, and under each the `code`s it answers. */
export type Errors = Partial<
    Record<
        400 | 401 | 403 | 404 | 409 | 410 | 412 | 413 | 422 | 423 | 428 | 429 | 502 | 503,
        readonly string[]
    >
>

/** The groups put together, each code once under its status. */
export function merged(...groups: Errors[]): Errors {
    const all = new Map<string, Set<string>>()

    for (const group of groups) {
        for (const [status, codes] of Object.entries(group)) {
            all.set(status, new Set([...(all.get(status) ?? []), ...codes]))
        }
    }

    return Object.fromEntries([...all].map(([status, codes]) => [status, [...codes].sort()]))
}

/** A header that refusals of one status and `code` carry. */
export interface RefusalHeader {
    status: keyof Errors
    code: string
    name: string
    /** Not every such refusal has it. */
    sometimes?: boolean
}

/**
 * How a route that keeps another tool's contract refuses: with a body of its own and no `code`, not with
 * problem details. It may also refuse with 200, as `ok: false`.
 */
export interface OwnRefusals {
    body: z.ZodType
    /** The statuses of 400 and up, and when each is answered. */
    statuses: Readonly<Record<number, string>>
    /** Those of them that carry Retry-After. */
    retryAfter?: readonly number[]
}

export interface RouteDoc {
    /** Its operationId, unique in the document: generated clients name their functions by it. */
    id: string
    summary: string
    caller: Caller
    /** The success statuses and what each carries, null for nothing. */
    answers: Partial<Record<200 | 201 | 202 | 204, z.ZodType | null>>
    /** The content type of the answers, when it is not application/json. */
    contentType?: string
    query?: Parameter[]
    headers?: Parameter[]
    /** Headers a success answer carries. */
    answerHeaders?: string[]
    /** The body may be left out altogether. */
    bodyOptional?: boolean
    /** Refusals of its own: those its caller, body and paging bring are added by the document. */
    errors?: Errors
    refusalHeaders?: RefusalHeader[]
    /** In place of `errors`, and of what the caller and the body bring: none of those reaches such a route. */
    ownRefusals?: OwnRefusals
}

/** A JSON object whose fields are not described. */
export const anyObject = z.looseObject({})

export const paging: Parameter[] = [
    {
        name: 'limit',
        description: 'How many items to answer with.',
        schema: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT }
    },
    { name: 'cursor', description: 'The nextCursor of the page before.' }
]

export const ifMatch: Parameter = {
    name: 'If-Match',
    description: 'The ETag of the revision as you read it, so that nobody acts on an edit they have not seen.'
}

export interface Described {
    doc: RouteDoc
    /** The schema the route reads its body with. */
    body?: z.ZodType
}

const DESCRIBED = Symbol('described')

export function describe(doc: RouteDoc, body?: z.ZodType) {
    // Passes the request on and nothing else: answers and the order of checks are the handlers' alone.
    const passOn: MiddlewareHandler = (_, next) => next()

    return Object.assign(passOn, { [DESCRIBED]: { doc, body } })
}

export const describedBy = (handler: unknown) => (handler as { [DESCRIBED]?: Described })[DESCRIBED]
