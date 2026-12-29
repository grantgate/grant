// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { weeklyCron, weeklyDuration, weeklyOf } from './freeze-facts.ts'

describe('a weekly window in words', () => {
    it('is read from its cron and duration', () => {
        expect(weeklyOf('0 18 * * FRI', '62h')).toEqual({
            from: { day: 5, time: '18:00' },
            to: { day: 1, time: '08:00' }
        })
        expect(weeklyOf('30 9 * * 7', '90m')).toEqual({
            from: { day: 0, time: '09:30' },
            to: { day: 0, time: '11:00' }
        })
    })

    it('is left to its cron where it is not one time of every week', () => {
        for (const [cron, duration] of [
            ['0 18 * * FRI,SAT', '1h'],
            ['0 18 1 * *', '1h'],
            ['*/5 * * * *', '1h'],
            ['0 18 * JAN FRI', '1h'],
            ['0 18 * * FRI', '7d'],
            ['0 18 * * FRI', '90s'],
            ['0 18 * * FRI', 'long'],
            ['soon', '1h']
        ]) {
            expect(weeklyOf(cron, duration), `${cron} ${duration}`).toBeUndefined()
        }
        expect(weeklyOf(undefined, '1h')).toBeUndefined()
    })

    it('is written back as a cron and the time to the end', () => {
        const window = { from: { day: 5, time: '18:00' }, to: { day: 1, time: '08:30' } }

        expect(weeklyCron(window.from)).toBe('0 18 * * FRI')
        expect(weeklyDuration(window)).toBe('62h30m')
        expect(weeklyDuration({ from: window.from, to: { day: 5, time: '18:45' } })).toBe('45m')
        // The same time is no window, and not a week.
        expect(weeklyDuration({ from: window.from, to: window.from })).toBeUndefined()
        expect(weeklyCron({ day: 1, time: '' })).toBeUndefined()
    })
})
