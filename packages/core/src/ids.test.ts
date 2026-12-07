// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { uuidv7, uuidv7Generator } from './ids.ts'

describe('uuidv7', () => {
    it('lays out time, version and variant as RFC 9562 says', () => {
        const id = uuidv7(Date.UTC(2026, 11, 7), new Uint8Array(10).fill(0xff))
        expect(id).toBe('01a24dcc-d800-7fff-bfff-ffffffffffff')
        expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    })

    it('sorts by creation time', () => {
        let at = Date.UTC(2026, 0, 1)
        const ids = uuidv7Generator({
            now: () => {
                at += 1
                return new Date(at)
            }
        })
        const list = Array.from({ length: 50 }, () => ids.next())
        expect([...list].sort()).toEqual(list)
        expect(new Set(list).size).toBe(50)
    })
})
