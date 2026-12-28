// SPDX-License-Identifier: Apache-2.0
// The shared day field both list pages narrow by: a day of the reader's calendar, and its parts.
import { describe, expect, it } from 'vitest'
import { dayOf, LAST_DAY } from './day-pick.tsx'

describe('a day a list narrows by', () => {
    it('takes the days the calendar has, and only those', () => {
        expect(dayOf('2026-12-01')).toEqual({ year: 2026, month: 12, day: 1 })
        expect(dayOf('2024-02-29')).toEqual({ year: 2024, month: 2, day: 29 })
        expect(dayOf('2026-02-29')).toBeUndefined()
        expect(dayOf('2026-06-31')).toBeUndefined()
        expect(dayOf('2026-13-01')).toBeUndefined()
        expect(dayOf('0002-12-01')).toBeUndefined()
        expect(dayOf('1 December')).toBeUndefined()
    })

    it('does not let a date field write a year the API cannot read', () => {
        expect(LAST_DAY).toBe('9999-12-31')
    })
})
