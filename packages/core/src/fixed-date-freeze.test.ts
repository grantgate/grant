// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { fixedDateFreezeAt } from './fixed-date-freeze.ts'

const freeze = { start: '2027-04-12T00:00:00+07:00', end: '2027-04-16T00:00:00+07:00' }
const starts = new Date('2027-04-11T17:00:00Z')
const ends = new Date('2027-04-15T17:00:00Z')

describe('fixedDateFreezeAt', () => {
    it('uses the configured offsets and includes the start but excludes the end', () => {
        expect(fixedDateFreezeAt([freeze], new Date(starts.getTime() - 1))).toEqual({ kind: 'inactive' })
        expect(fixedDateFreezeAt([freeze], starts)).toEqual({ kind: 'active', endsAt: ends })
        expect(fixedDateFreezeAt([freeze], new Date(ends.getTime() - 1))).toEqual({
            kind: 'active',
            endsAt: ends
        })
        expect(fixedDateFreezeAt([freeze], ends)).toEqual({ kind: 'inactive' })
    })

    it('returns the latest end among active windows only', () => {
        const later = { start: freeze.start, end: '2027-04-17T00:00:00+07:00' }
        const future = { start: freeze.end, end: '2027-04-18T00:00:00+07:00' }
        expect(fixedDateFreezeAt([later, future, freeze], starts)).toEqual({
            kind: 'active',
            endsAt: new Date(later.end)
        })
        expect(fixedDateFreezeAt([], starts)).toEqual({ kind: 'inactive' })
    })

    it('does not round a fractional-millisecond boundary down', () => {
        const window = { start: '2027-04-11T17:00:00.0001Z', end: '2027-04-11T17:00:00.01001Z' }
        const first = Date.parse(window.start)
        const last = Date.parse(window.end)
        expect(fixedDateFreezeAt([window], new Date(first))).toEqual({ kind: 'inactive' })
        expect(fixedDateFreezeAt([window], new Date(first + 1))).toEqual({
            kind: 'active',
            endsAt: new Date(last + 1)
        })
        expect(fixedDateFreezeAt([window], new Date(last))).toEqual({
            kind: 'active',
            endsAt: new Date(last + 1)
        })
        expect(fixedDateFreezeAt([window], new Date(last + 1))).toEqual({ kind: 'inactive' })
    })

    it('fails closed for an invalid clock or window even after an active match', () => {
        expect(fixedDateFreezeAt([], new Date(NaN))).toEqual({ kind: 'unavailable' })
        expect(fixedDateFreezeAt([], null as unknown as Date)).toEqual({ kind: 'unavailable' })
        expect(fixedDateFreezeAt(null as never, starts)).toEqual({ kind: 'unavailable' })
        for (const end of [
            '2027-04-16T00:00:00',
            '2027-04-31T00:00:00Z',
            '2027-04-11T17:00:00Z',
            '2027-04-11T16:59:59Z',
            '2027-05-12T00:00:00.001+07:00'
        ]) {
            expect(fixedDateFreezeAt([freeze, { ...freeze, end }], starts)).toEqual({ kind: 'unavailable' })
        }
        const max = { ...freeze, end: '2027-05-12T00:00:00+07:00' }
        expect(fixedDateFreezeAt([max], starts)).toEqual({ kind: 'active', endsAt: new Date(max.end) })
    })
})
