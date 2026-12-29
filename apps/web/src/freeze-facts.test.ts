// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { localTime, weeklyCron, weeklyDuration, weeklyOf, zonedTime } from './freeze-facts.ts'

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

describe('a date of a freeze', () => {
    it('is written with the offset the zone has then', () => {
        expect(zonedTime('2027-04-12T00:00', 'Asia/Bangkok')).toBe('2027-04-12T00:00:00+07:00')
        expect(zonedTime('2026-12-24T00:00', 'America/New_York')).toBe('2026-12-24T00:00:00-05:00')
        expect(zonedTime('2027-07-01T12:00', 'America/New_York')).toBe('2027-07-01T12:00:00-04:00')
        expect(zonedTime('2027-07-01T12:00', 'UTC')).toBe('2027-07-01T12:00:00+00:00')
        // New York skips 02:30 on 14 March 2027.
        expect(zonedTime('2027-03-14T02:30', 'America/New_York')).toBe('2027-03-14T03:00:00-04:00')
    })

    it('is shown by the zone’s clock', () => {
        expect(localTime('2027-04-11T17:00:00Z', 'Asia/Bangkok')).toBe('2027-04-12T00:00')
        expect(localTime('soon', 'UTC')).toBeUndefined()
        // Without its offset a time is no instant: the browser would read it by its own clock.
        expect(localTime('2027-04-12T00:00:00', 'Asia/Bangkok')).toBeUndefined()
        expect(localTime('2027-04-12', 'Asia/Bangkok')).toBeUndefined()
        expect(localTime('2027-04-11T17:00:00Z', 'Mars/Olympus')).toBeUndefined()
        expect(zonedTime('2027-02-30T00:00', 'UTC')).toBeUndefined()
    })
})
