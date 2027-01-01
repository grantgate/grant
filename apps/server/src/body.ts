// SPDX-License-Identifier: Apache-2.0
// Reading a JSON body against a schema, with issues as RFC 6901 pointers for `validation.failed` (09 §14).

import { said } from '@grantgate/words'
import type { Context } from 'hono'
import type { z } from 'zod'

const NOT_JSON = {
    pointer: '',
    code: 'invalid_json',
    ...said('request.not_json', { message: 'Send a JSON body.' })
}

export async function readBody<T>(c: Context, schema: z.ZodType<T>) {
    let raw: unknown

    try {
        raw = await c.req.json()
    } catch {
        return {
            ok: false as const,
            issues: [NOT_JSON]
        }
    }

    return parsed(schema.safeParse(raw))
}

function parsed<T>(result: z.ZodSafeParseResult<T>) {
    return result.success
        ? { ok: true as const, value: result.data }
        : {
              ok: false as const,
              // The first ones say what to fix; a body of thousands of wrong items is not answered with all.
              issues: result.error.issues.slice(0, 100).map((issue) => ({
                  pointer: issue.path.map((segment) => `/${String(segment)}`).join(''),
                  code: issue.code,
                  // A record's key says only that it is invalid: what is wrong with it is inside.
                  message:
                      issue.code === 'invalid_key'
                          ? (issue.issues[0]?.message ?? issue.message)
                          : issue.message
              }))
          }
}

/** The same, for a body already read as text. */
export function readJson<T>(text: string, schema: z.ZodType<T>) {
    let raw: unknown

    try {
        raw = JSON.parse(text)
    } catch {
        return {
            ok: false as const,
            issues: [NOT_JSON]
        }
    }

    return parsed(schema.safeParse(raw))
}

/** A body nothing in which is required: none at all reads as `{}`. */
export async function readOptional<T>(c: Context, schema: z.ZodType<T>) {
    const text = await c.req.text()

    return readJson(text.trim() === '' ? '{}' : text, schema)
}
