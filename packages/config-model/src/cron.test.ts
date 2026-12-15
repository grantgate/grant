// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { compileCron, isCron } from './index.ts'

const friday = { minute: 18, hour: 18, day: 11, month: 12, weekday: 5 }

const matches = (cron: string, overrides: Partial<typeof friday> = {}) =>
    compileCron(cron)?.({ ...friday, ...overrides })

describe('compileCron', () => {
    it('matches lists, inclusive ranges, steps, and names', () => {
        const cron = '  0,10-18/4\t18 * nOv-Dec MON-FRI  '
        expect(matches(cron)).toBe(true)
        expect(matches(cron, { minute: 0, month: 11, weekday: 1 })).toBe(true)
        expect(matches(cron, { minute: 17 })).toBe(false)
        expect(matches(cron, { hour: 19 })).toBe(false)
        expect(matches(cron, { month: 10 })).toBe(false)
        expect(matches(cron, { weekday: 6 })).toBe(false)
    })

    it.each(['SUN', '0', '7', 'SAT-7'])('matches Sunday via %s', (sunday) => {
        expect(matches(`* * * * ${sunday}`, { weekday: 0 })).toBe(true)
        expect(matches(`* * * * ${sunday}`)).toBe(false)
    })

    it('finds the latest matching minute of a selected day without looking ahead', () => {
        const cron = compileCron('10,40 8,18 * DEC FRI')
        expect(cron?.latestMinuteOfDay(friday, 18 * 60 + 40)).toBe(18 * 60 + 40)
        expect(cron?.latestMinuteOfDay(friday, 18 * 60 + 39)).toBe(18 * 60 + 10)
        expect(cron?.latestMinuteOfDay(friday, 18 * 60 + 9)).toBe(8 * 60 + 40)
        expect(cron?.latestMinuteOfDay(friday, 8 * 60 + 9)).toBeUndefined()
        expect(cron?.latestMinuteOfDay({ ...friday, weekday: 6 }, 1439)).toBeUndefined()
        expect(cron?.latestMinuteOfDay(friday, 1440)).toBeUndefined()
    })

    it('matches either day restriction when both day fields are restricted', () => {
        const cron = '* * 10 * fri'
        expect(matches(cron)).toBe(true)
        expect(matches(cron, { day: 10, weekday: 4 })).toBe(true)
        expect(matches(cron, { weekday: 4 })).toBe(false)
    })

    it('requires both matches when a day field starts with a wildcard, including with a step', () => {
        expect(matches('* * */2 * fri')).toBe(true)
        expect(matches('* * */2 * fri', { day: 12 })).toBe(false)
        expect(matches('* * */2 * fri', { weekday: 4 })).toBe(false)
        expect(matches('* * 10 * *')).toBe(false)
    })

    it.each(['0 0 * *', '* * * * * *', '60 * * * *', '*/0 * * * *', '30-10 * * * *', '0,,1 * * * *'])(
        'rejects invalid expression %s',
        (cron) => expect(compileCron(cron)).toBeUndefined()
    )

    it.each(['0 18 31 FEB *', '0 18 30 FEB */2', '0 18 31 APR,JUN *'])(
        'refuses a legacy schedule with no possible Gregorian day: %s',
        (cron) => {
            expect(isCron(cron)).toBe(true)
            expect(compileCron(cron)).toBeUndefined()
        }
    )

    it('preserves leap day, month lists and independent weekday matches', () => {
        expect(matches('18 18 29 FEB *', { day: 29, month: 2 })).toBe(true)
        expect(matches('18 18 31 APR,MAY *', { day: 31, month: 5 })).toBe(true)
        expect(matches('18 18 31 FEB FRI', { day: 13, month: 2 })).toBe(true)
        expect(matches('18 18 31 FEB FRI', { day: 31, month: 2 })).toBe(false)
    })

    it('does not let a valid day match hide an invalid day input', () => {
        expect(matches('* * 15 * fri', { day: 0 })).toBe(false)
        expect(matches('* * 15 * fri', { day: 15, weekday: 7 })).toBe(false)
    })

    it('treats a stride wider than the field as matching only the start', () => {
        const cron = '*/9007199254740992 * * * *'
        expect(matches(cron, { minute: 0 })).toBe(true)
        expect(matches(cron, { minute: 1 })).toBe(false)
    })

    it.each(['*/2/3 * * * *', '1-2-3 * * * *', '4/3 * * * *', '* * *,15 * fri', '* * 15,* * fri'])(
        'refuses to schedule legacy expression %s without making old revisions unreadable',
        (cron) => {
            expect(isCron(cron)).toBe(true)
            expect(compileCron(cron)).toBeUndefined()
        }
    )
})
