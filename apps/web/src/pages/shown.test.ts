// SPDX-License-Identifier: Apache-2.0
// How days, times and lengths of time are written.

import { describe, expect, it } from 'vitest'
import { dayText, durationText, momentText } from './shown.ts'

const NOW = Date.parse('2026-12-10T12:00:00Z')
const day = (at: string) => dayText(at, NOW, 'UTC')

describe('a day and time', () => {
    it('says today by the clock, yesterday by name and earlier days by date', () => {
        expect(day('2026-12-10T11:59:30Z')).toBe('Just now')
        expect(day('2026-12-10T08:31:00Z')).toBe('08:31')
        expect(day('2026-12-09T17:02:00Z')).toBe('Yesterday, 17:02')
        expect(day('2026-12-08T22:00:00Z')).toBe('Tue 8 Dec, 22:00')
        expect(day('2025-12-08T22:00:00Z')).toBe('Mon, 8 Dec 2025, 22:00')
    })

    it('takes yesterday from the calendar, when the clocks go forward or back', () => {
        const ny = (at: string, now: string) => dayText(at, Date.parse(now), 'America/New_York')

        // 00:30 the day after the clocks went forward: 24 hours earlier is two days back.
        expect(ny('2026-03-08T00:45:00-05:00', '2026-03-09T00:30:00-04:00')).toBe('Yesterday, 00:45')
        // 23:30 on the day the clocks went back: 24 hours earlier is still the same day.
        expect(ny('2026-10-31T12:00:00-04:00', '2026-11-01T23:30:00-05:00')).toBe('Yesterday, 12:00')
        expect(ny('2026-11-01T00:15:00-04:00', '2026-11-01T23:30:00-05:00')).toBe('00:15')
        expect(ny('2026-12-31T12:00:00-05:00', '2027-01-01T09:00:00-05:00')).toBe('Yesterday, 12:00')
    })
})

describe('a moment of a run', () => {
    it('gives its day only where it is not that of the moment before', () => {
        const moment = (at: string, before: string) => momentText(at, before, NOW, 'UTC')

        expect(moment('2026-12-10T10:00:05Z', '2026-12-10T08:00:00Z')).toBe('10:00:05')
        expect(moment('2026-12-10T10:00:05Z', '2026-12-09T23:00:00Z')).toBe('Today, 10:00:05')
        expect(moment('2026-12-09T23:00:00Z', '2026-12-09T08:00:00Z')).toBe('23:00:00')
        expect(moment('2026-12-11T10:45:00Z', '2026-12-10T10:45:00Z')).toBe('Fri 11 Dec, 10:45:00')
    })
})

describe('a length of time', () => {
    it('is written by its two largest parts', () => {
        expect([0, 4_400, 60_000, 168_000, 7_200_000, -5_000].map(durationText)).toEqual([
            '0s',
            '4s',
            '1m 00s',
            '2m 48s',
            '2h 00m',
            '0s'
        ])
    })
})
