// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { ApiError } from './api.ts'
import { requireFiniteConfigNumbers } from './config-json.ts'

const caught = (document: unknown) => {
    try {
        requireFiniteConfigNumbers(document)
    } catch (error) {
        return error as ApiError
    }

    throw new Error('The document was taken.')
}

const nested = (depth: number) => {
    let value: unknown = 1
    for (let level = 0; level <= depth; level += 1) value = { inner: value }

    return value
}

describe('requireFiniteConfigNumbers', () => {
    it('takes finite numbers and a document no deeper than the limit', () => {
        expect(() => requireFiniteConfigNumbers({ a: 1, b: [2, null, 'x'] })).not.toThrow()
        expect(() => requireFiniteConfigNumbers(nested(20))).not.toThrow()
    })

    it('refuses JSON nested too deeply, in English and as a key', () => {
        const error = caught(nested(100))

        expect(error).toBeInstanceOf(ApiError)
        expect(error.code).toBe('json')
        expect(error.message).toBe('The JSON is nested too deeply. Flatten it and try again.')
        expect(error.terms).toEqual({ key: 'json.tooDeep' })
    })

    it('refuses a number outside the JSON range, in English and as a key', () => {
        const error = caught({ value: Number.POSITIVE_INFINITY })

        expect(error).toBeInstanceOf(ApiError)
        expect(error.code).toBe('json')
        expect(error.message).toBe(
            'A number is outside the supported JSON range. Replace it with a finite number and try again.'
        )
        expect(error.terms).toEqual({ key: 'json.outOfRange' })
    })
})
