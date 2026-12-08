// SPDX-License-Identifier: Apache-2.0
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { canonicalJson, documentHash } from './canonical.ts'

/** Property tests run hundreds of cases; a busy CI runner needs more than the default 5 s. */
const PROPERTY_TIMEOUT = 30_000

describe('canonicalJson', () => {
    it('sorts keys at every level and drops undefined', () => {
        expect(canonicalJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: undefined } })).toBe(
            '{"a":{"d":[3,{"x":2,"y":1}]},"b":1}'
        )
    })

    it('is the same for any key order', { timeout: PROPERTY_TIMEOUT }, () => {
        fc.assert(
            fc.property(fc.dictionary(fc.string(), fc.jsonValue({ maxDepth: 2 })), (value) => {
                const reversed = Object.fromEntries(Object.entries(value).reverse())
                expect(canonicalJson(reversed)).toBe(canonicalJson(value))
                expect(JSON.parse(canonicalJson(value))).toEqual(JSON.parse(JSON.stringify(value)))
            })
        )
    })

    it('refuses values that are not JSON', () => {
        expect(() => canonicalJson({ a: Number.NaN })).toThrow(TypeError)
        expect(() => canonicalJson({ a: () => 1 })).toThrow(TypeError)
    })
})

describe('documentHash', () => {
    it('is SHA-256 of the canonical JSON', async () => {
        // printf '{"a":1,"b":"ข"}' | sha256sum
        expect(await documentHash({ b: 'ข', a: 1 })).toBe(
            '86a70b425b51eef6896239aacfa2e133ab52d16d4f344f6b53618763a84fc8d2'
        )
        expect(await documentHash({ a: 1 })).toMatch(/^[0-9a-f]{64}$/)
        expect(await documentHash({ a: 1 })).not.toBe(await documentHash({ a: 2 }))
    })
})
