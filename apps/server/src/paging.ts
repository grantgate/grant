// SPDX-License-Identifier: Apache-2.0
// Cursor pages (09 §12): `?limit=` (1 to 200, 50 by default) and `?cursor=`, the `nextCursor` of the page
// before. A cursor is the position of the last item, as JSON in base64url; one Grant did not make is refused
// with 422 rather than reaching the database.

import { type Quoted, said, type Words } from '@grantgate/words'
import type { Context } from 'hono'
import { problem } from './problem.ts'
import { UNSTORABLE } from './unstorable.ts'

export const DEFAULT_LIMIT = 50
export const MAX_LIMIT = 200

export const writeCursor = (position: readonly (string | number)[]) =>
    Buffer.from(JSON.stringify(position)).toString('base64url')

/**
 * A timestamp as Grant writes them: any `toISOString()` of a year from 1 to 9999, which is what it writes
 * for every time it stores (a release dated 1970 by a clock that was never set included). Years past 9999
 * are not ISO 8601 as SQLite compares them, and Postgres refuses years beyond its range.
 */
export function cursorTime(value: unknown): Date | null {
    if (typeof value !== 'string') {
        return null
    }

    const at = new Date(value)

    return !Number.isNaN(at.getTime()) &&
        at.toISOString() === value &&
        at.getUTCFullYear() >= 1 &&
        at.getUTCFullYear() <= 9999
        ? at
        : null
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * A UUID part of a position, lowercase as Grant writes ids: compared as text on SQLite and as a uuid on
 * Postgres, which agree only on lowercase UUIDs.
 */
export const cursorUuid = (value: unknown) =>
    typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null

/** A short text part of a position: an id or a slug. Postgres cannot compare U+0000 or half a pair. */
export const cursorText = (value: unknown) =>
    typeof value === 'string' && value.length > 0 && value.length <= 200 && !UNSTORABLE.test(value)
        ? value
        : null

/**
 * The page a request asks for, or the 422 that refuses it. `read` turns a cursor's decoded parts into a
 * position, or null when they are not one.
 */
export function readPage<T>(
    c: Context,
    read: (parts: unknown[]) => T | null
):
    | { ok: true; limit: number; after?: T }
    | { ok: false; response: Response; errors: { pointer: string; code: string; message: string }[] } {
    const limit = Number(c.req.query('limit') ?? DEFAULT_LIMIT)
    const cursor = c.req.query('cursor')
    let after: T | null | undefined

    if (cursor !== undefined) {
        try {
            const parts = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown
            after = Array.isArray(parts) ? read(parts) : null
        } catch {
            after = null
        }
    }

    const badLimit = !Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT

    if (badLimit || after === null) {
        const max = { max: MAX_LIMIT }
        const errors = [
            ...(after === null
                ? [
                      {
                          pointer: '/cursor',
                          code: 'invalid',
                          ...said('validation.page_cursor', { message: 'Not a cursor Grant gave.' })
                      }
                  ]
                : []),
            ...(badLimit
                ? [
                      {
                          pointer: '/limit',
                          code: 'invalid',
                          ...said('validation.page_limit', {
                              params: max,
                              message: `From 1 to ${MAX_LIMIT}.`
                          })
                      }
                  ]
                : [])
        ]

        return {
            ok: false,
            errors,
            response: problem(c, {
                status: 422,
                code: 'validation.failed',
                ...said('validation.failed.page', {
                    params: max,
                    title: 'Invalid page',
                    detail: `Send limit as a whole number from 1 to ${MAX_LIMIT}, and cursor as the nextCursor of the previous page.`
                }),
                errors
            })
        }
    }

    return after === undefined ? { ok: true, limit } : { ok: true, limit, after }
}

/** Why one filter is not taken: its message, and what names it inside the refusal's detail. */
export const filterReason = (message: string, named: (detail: string) => { words: Words }) => ({
    message,
    words: named(message).words
})

/**
 * The refusal of a list's filters, each under the name the dashboard gives it and with why, so that a page can
 * say it in its own language.
 */
export function filterRefusal(
    names: Readonly<Record<string, string>>,
    errors: ReadonlyArray<{ pointer: string; message: string; words?: Words }>
) {
    const heading = said('filter.heading', { title: 'Invalid filter' })
    const lead = said('filter.change', {
        detail: `Change ${errors
            .map(({ pointer, message }) => `${names[pointer]} (${message.replace(/\.$/, '')})`)
            .join(' and ')}, then list again.`
    })
    const each = errors.flatMap(
        ({ pointer, message, words }): Array<Words | Quoted> => [
            { id: 'filter.named', params: { filter: pointer.slice(1) } },
            words ?? { english: message }
        ]
    )

    return {
        title: heading.title,
        detail: lead.detail,
        words: { title: [heading.words], detail: [lead.words, ...each] }
    }
}
