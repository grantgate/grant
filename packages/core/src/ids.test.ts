// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { uuidv7, uuidv7Generator } from './ids.ts'

const FORMAT = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

describe('uuidv7', () => {
    it('lays out time, version, sequence and variant as RFC 9562 says', () => {
        const id = uuidv7(Date.UTC(2026, 11, 7), 0xabc, new Uint8Array(8).fill(0xff))
        expect(id).toBe('01a24dcc-d800-7abc-bfff-ffffffffffff')
        expect(id).toMatch(FORMAT)
    })

    it('sorts by creation order even within one millisecond', () => {
        const fixed = new Date(Date.UTC(2026, 0, 1))
        const ids = uuidv7Generator({ now: () => fixed })
        const list = Array.from({ length: 10_000 }, () => ids.next())

        expect([...list].sort()).toEqual(list)
        expect(new Set(list).size).toBe(list.length)
        expect(list.every((id) => FORMAT.test(id))).toBe(true)
    })

    it('stays in order when the clock goes back', () => {
        const times = [2000, 2001, 1000, 1000, 2001, 5000]
        const ids = uuidv7Generator({ now: () => new Date(times.shift() ?? 0) })
        const list = Array.from({ length: 6 }, () => ids.next())

        expect([...list].sort()).toEqual(list)
    })
})
