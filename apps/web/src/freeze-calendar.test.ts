// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { freezeCalendar } from './freeze-calendar.ts'

const weekend = { id: 'w', cron: '0 18 * * FRI', duration: '62h', reason: 'Weekend' }
// A Tuesday, the 29th of December.
const now = new Date('2026-12-29T03:00:00Z')
const day = (calendar: ReturnType<typeof freezeCalendar>, date: string) =>
    calendar?.days.find((each) => each.date === date)

describe('the four weeks of a calendar', () => {
    it('start on the Monday of this week by the project’s clock', () => {
        const calendar = freezeCalendar({}, 'Asia/Bangkok', now)

        expect(calendar?.days).toHaveLength(28)
        expect(calendar?.days[0]?.date).toBe('2026-12-28')
        expect(calendar?.days.filter(({ today }) => today).map(({ date }) => date)).toEqual(['2026-12-29'])
        // Sunday evening in UTC is Monday in Bangkok.
        const early = freezeCalendar({}, 'Asia/Bangkok', new Date('2027-01-03T20:00:00Z'))
        expect(early?.days[0]?.date).toBe('2027-01-04')
    })

    it('cover each day’s frozen part, by the clock of the project', () => {
        const calendar = freezeCalendar({ freeze: [weekend] }, 'Asia/Bangkok', now)

        expect(day(calendar, '2027-01-01')?.frozen).toEqual([[0.75, 1]])
        expect(day(calendar, '2027-01-02')?.frozen).toEqual([[0, 1]])
        expect(day(calendar, '2027-01-04')?.frozen).toEqual([[0, 1 / 3]])
        expect(day(calendar, '2027-01-05')?.frozen).toEqual([])
        // Five weekends touch the four weeks: the one before them ends on their first morning.
        expect(calendar?.spans.map(({ reason }) => reason)).toEqual(Array(5).fill('Weekend'))
    })

    it('join windows that overlap into one band, and list both', () => {
        const calendar = freezeCalendar(
            {
                freezeDates: [
                    { id: 'a', start: '2026-12-30T00:00:00Z', end: '2026-12-30T12:00:00Z', reason: 'A' },
                    { id: 'b', start: '2026-12-30T06:00:00Z', end: '2026-12-30T18:00:00Z', reason: 'B' }
                ]
            },
            'UTC',
            now
        )

        expect(day(calendar, '2026-12-30')?.frozen).toEqual([[0, 0.75]])
        expect(calendar?.spans.map(({ reason }) => reason)).toEqual(['A', 'B'])
    })

    it('measures a day the clock changes by its own length', () => {
        const calendar = freezeCalendar(
            { freeze: [{ id: 'x', cron: '0 0 * * SUN', duration: '1h', reason: 'X' }] },
            'America/New_York',
            new Date('2027-03-10T12:00:00Z')
        )

        expect(day(calendar, '2027-03-14')?.frozen).toEqual([[0, 1 / 23]])
    })

    it('reads no list longer than admission takes', () => {
        const freeze = Array.from({ length: 21 }, (_, at) => ({
            id: `w${at}`,
            cron: '0 0 * * *',
            duration: '1h'
        }))
        const calendar = freezeCalendar({ freeze }, 'UTC', new Date('2026-12-29T12:00:00Z'))

        expect(calendar?.spans).toEqual([])
        expect(calendar?.lists).toEqual(['freeze'])
    })

    it('names what it cannot read, and reads nothing by a zone it does not know', () => {
        const calendar = freezeCalendar(
            { freeze: [{ ...weekend, cron: 'soon' }], freezeDates: 'holidays' },
            'UTC',
            now
        )

        expect(calendar?.unreadable).toEqual(['Weekend'])
        expect(calendar?.lists).toEqual(['freezeDates'])
        expect(calendar?.spans).toEqual([])
        expect(freezeCalendar({}, 'Mars/Olympus', now)).toBeUndefined()
    })
})
