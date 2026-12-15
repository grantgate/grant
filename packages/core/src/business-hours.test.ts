// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { businessHoursAt } from './business-hours.ts'

const hours = {
    days: {
        mon: [
            ['09:00', '12:00'],
            ['13:00', '18:00']
        ]
    },
    holidays: [],
    outside: 'block'
} satisfies NonNullable<Parameters<typeof businessHoursAt>[0]>
const at = (timestamp: string) => new Date(timestamp)

describe('business hours', () => {
    it.each([
        ['2026-12-14T08:59:59.999Z', 'outside'],
        ['2026-12-14T09:00:00Z', 'inside'],
        ['2026-12-14T12:00:00Z', 'outside'],
        ['2026-12-14T13:00:00Z', 'inside'],
        ['2026-12-14T17:59:59.999Z', 'inside'],
        ['2026-12-14T18:00:00Z', 'outside'],
        ['2026-12-15T10:00:00Z', 'outside']
    ])('evaluates opening, breaks and closing in UTC at %s', (instant, kind) => {
        expect(businessHoursAt(hours, at(instant)).kind).toBe(kind)
    })

    it('includes the last local minute before 24:00 but not the next day', () => {
        const schedule = {
            ...hours,
            timezone: 'Asia/Bangkok',
            days: { mon: [['18:00', '24:00']] as [string, string][] }
        }
        expect(businessHoursAt(schedule, at('2026-12-14T16:59:59.999Z'))).toEqual({ kind: 'inside' })
        expect(businessHoursAt(schedule, at('2026-12-14T17:00:00Z'))).toEqual({
            kind: 'outside',
            policy: 'block'
        })
    })

    it('uses the project time zone unless the schedule sets its own', () => {
        const instant = at('2026-12-14T02:00:00Z')
        expect(businessHoursAt(hours, instant, 'Asia/Bangkok')).toEqual({ kind: 'inside' })
        expect(businessHoursAt({ ...hours, timezone: 'UTC' }, instant, 'Asia/Bangkok')).toEqual({
            kind: 'outside',
            policy: 'block'
        })
    })

    it('uses the local date for holidays across UTC midnight', () => {
        const midnight = {
            ...hours,
            timezone: 'Asia/Bangkok',
            days: { mon: [['00:00', '01:00']] as [string, string][] }
        }
        const instant = at('2026-12-13T17:00:00Z')
        expect(businessHoursAt(midnight, instant)).toEqual({ kind: 'inside' })
        expect(
            businessHoursAt({ ...midnight, holidays: ['2026-12-14'], outside: 'require_approval' }, instant)
        ).toEqual({ kind: 'outside', policy: 'require_approval' })
    })

    it('uses wall-clock hours during both a repeated and a missing DST hour', () => {
        const schedule = {
            ...hours,
            timezone: 'America/New_York',
            days: { sun: [['01:00', '03:00']] as [string, string][] },
            outside: 'break_glass' as const
        }
        const repeatedHour = { ...schedule, days: { sun: [['01:15', '01:45']] as [string, string][] } }
        expect(businessHoursAt(repeatedHour, at('2026-11-01T05:30:00Z')).kind).toBe('inside')
        expect(businessHoursAt(repeatedHour, at('2026-11-01T05:45:00Z')).kind).toBe('outside')
        expect(businessHoursAt(repeatedHour, at('2026-11-01T06:30:00Z')).kind).toBe('inside')
        expect(businessHoursAt(schedule, at('2026-03-08T06:59:59Z')).kind).toBe('inside')
        expect(businessHoursAt(schedule, at('2026-03-08T07:00:00Z'))).toEqual({
            kind: 'outside',
            policy: 'break_glass'
        })
    })

    it('never treats an uncomputable schedule as inside', () => {
        expect(businessHoursAt({ ...hours, timezone: 'Invalid/Zone' }, at('2026-12-14T09:00:00Z'))).toEqual({
            kind: 'unavailable'
        })
        expect(businessHoursAt(hours, at('2026-12-14T09:00:00Z'), 'Invalid/Zone')).toEqual({
            kind: 'unavailable'
        })
        expect(
            businessHoursAt({ ...hours, timezone: 'Invalid/Zone' }, at('2026-12-14T09:00:00Z'), 'UTC')
        ).toEqual({ kind: 'unavailable' })
        expect(businessHoursAt(hours, undefined as never)).toEqual({ kind: 'unavailable' })
        expect(businessHoursAt(hours, at('0000-01-03T10:00:00Z'))).toEqual({ kind: 'unavailable' })
        expect(businessHoursAt(hours, at('+010000-01-03T10:00:00Z'))).toEqual({ kind: 'unavailable' })
        expect(businessHoursAt(hours, new Date(NaN))).toEqual({ kind: 'unavailable' })
        expect(businessHoursAt(null, at('2026-12-14T09:00:00Z'))).toEqual({ kind: 'inside' })
    })
})
