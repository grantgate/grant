// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from 'vitest'
import { localCalendar } from './local-calendar.ts'

const at = (value: string) => Date.parse(value)

describe('localCalendar', () => {
    it('projects dates across midnight and preserves a fractional-hour zone offset', () => {
        const project = localCalendar('Asia/Kathmandu')
        expect(project?.(at('2026-12-12T18:17:59Z'))).toEqual({
            weekdayName: 'sun',
            weekday: 0,
            month: 12,
            day: 13,
            hour: 0,
            minute: 2,
            date: '2026-12-13',
            time: '00:02'
        })
        expect(project?.(at('2026-12-13T18:15:00Z'))).toMatchObject({ weekdayName: 'mon', weekday: 1 })
    })

    it('projects both copies of a repeated hour to the same calendar minute', () => {
        const project = localCalendar('America/New_York')
        const first = project?.(at('2026-11-01T05:30:00Z'))
        expect(first).toMatchObject({ date: '2026-11-01', time: '01:30' })
        expect(project?.(at('2026-11-01T06:30:00Z'))).toEqual(first)
    })

    it('does not project an invalid time zone, invalid instant or unsupported year', () => {
        expect(localCalendar('Invalid/Zone')).toBeUndefined()
        expect(localCalendar('')).toBeUndefined()
        const project = localCalendar('UTC')
        for (const instant of [
            NaN,
            -0.5,
            Infinity,
            8.64e15 + 1,
            at('0000-01-03T10:00:00Z'),
            at('+010000-01-03T10:00:00Z')
        ]) {
            expect(project?.(instant)).toBeUndefined()
        }
    })

    it('fails closed if the formatter cannot project an otherwise valid instant', () => {
        const spy = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts').mockImplementation(() => {
            throw new RangeError('Formatting unavailable')
        })
        try {
            expect(localCalendar('UTC')?.(0)).toBeUndefined()
        } finally {
            spy.mockRestore()
        }
    })
})
