// SPDX-License-Identifier: Apache-2.0
// Cursor pages (09 §12): `?limit=` (1 to 200, 50 by default) and `?cursor=`, the `nextCursor` of the page
// before. A cursor is the position of the last item, as JSON in base64url; one Grant did not make is refused
// with 422 rather than reaching the database.

import type { Context } from 'hono'
import { problem } from './problem.ts'

export const DEFAULT_LIMIT = 50
export const MAX_LIMIT = 200

export const writeCursor = (position: readonly (string | number)[]) =>
    Buffer.from(JSON.stringify(position)).toString('base64url')

/** A timestamp as Grant writes them, within years every dialect stores. */
export function cursorTime(value: unknown): Date | null {
    if (typeof value !== 'string') {
        return null
    }

    const at = new Date(value)

    return !Number.isNaN(at.getTime()) &&
        at.toISOString() === value &&
        at.getUTCFullYear() >= 2000 &&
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

/** A short text part of a position: an id or a slug. */
export const cursorText = (value: unknown) =>
    typeof value === 'string' && value.length > 0 && value.length <= 200 ? value : null

/**
 * The page a request asks for, or the 422 that refuses it. `read` turns a cursor's decoded parts into a
 * position, or null when they are not one.
 */
export function readPage<T>(
    c: Context,
    read: (parts: unknown[]) => T | null
): { ok: true; limit: number; after?: T } | { ok: false; response: Response } {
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
        return {
            ok: false,
            response: problem(c, {
                status: 422,
                code: 'validation.failed',
                title: 'Invalid page',
                detail: `Send limit as a whole number from 1 to ${MAX_LIMIT}, and cursor as the nextCursor of the previous page.`,
                errors: [
                    ...(after === null
                        ? [{ pointer: '/cursor', code: 'invalid', message: 'Not a cursor Grant gave.' }]
                        : []),
                    ...(badLimit
                        ? [{ pointer: '/limit', code: 'invalid', message: `From 1 to ${MAX_LIMIT}.` }]
                        : [])
                ]
            })
        }
    }

    return after === undefined ? { ok: true, limit } : { ok: true, limit, after }
}
