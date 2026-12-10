// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { readJson } from './body.ts'

describe('readJson', () => {
    it('reads a body against its schema, with issues as pointers', () => {
        expect(readJson('{"a": "x"}', z.strictObject({ a: z.string() }))).toEqual({
            ok: true,
            value: { a: 'x' }
        })
        expect(readJson('{"a": 1}', z.strictObject({ a: z.string() }))).toMatchObject({
            ok: false,
            issues: [{ pointer: '/a', code: 'invalid_type' }]
        })
        expect(readJson('not json', z.string())).toMatchObject({
            ok: false,
            issues: [{ code: 'invalid_json' }]
        })
    })

    it('answers a body of thousands of wrong items with the first hundred', () => {
        const read = readJson(JSON.stringify(Array(5000).fill(0)), z.array(z.string()))

        expect(read.ok).toBe(false)
        expect(read.ok ? [] : read.issues).toHaveLength(100)
    })
})
