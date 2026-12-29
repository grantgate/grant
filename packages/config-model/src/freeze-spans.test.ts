// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { recurringFreezeSpans } from './freeze-spans.ts'

const at = (value: string) => Date.parse(value)
const spans = (cron: string, duration: string, from: string, to: string, zone = 'UTC') =>
    recurringFreezeSpans({ cron, duration }, zone, at(from), at(to))?.map(({ start, end }) => [
        new Date(start).toISOString(),
        new Date(end).toISOString()
    ])

describe('recurringFreezeSpans', () => {
    it('lists each weekly window in force in the stretch, whole', () => {
        // 11 December 2026 is a Friday.
        expect(spans('0 18 * * FRI', '62h', '2026-12-13T00:00:00Z', '2026-12-19T00:00:00Z')).toEqual([
            ['2026-12-11T18:00:00.000Z', '2026-12-14T08:00:00.000Z'],
            ['2026-12-18T18:00:00.000Z', '2026-12-21T08:00:00.000Z']
        ])
    })

    it('reads the clock of the window’s own zone before the project’s', () => {
        const window = { cron: '0 9 * * MON', duration: '1h', timezone: 'Asia/Bangkok' }
        const found = recurringFreezeSpans(
            window,
            'America/New_York',
            at('2026-12-14T00:00:00Z'),
            at('2026-12-15T00:00:00Z')
        )

        expect(found).toEqual([{ start: at('2026-12-14T02:00:00Z'), end: at('2026-12-14T03:00:00Z') }])
    })

    it('joins windows that touch or overlap', () => {
        expect(spans('0 * * * *', '1h', '2026-12-14T10:30:00Z', '2026-12-14T12:00:00Z')).toEqual([
            ['2026-12-14T10:00:00.000Z', '2026-12-14T12:00:00.000Z']
        ])
        expect(spans('0 10,11 * * *', '2h', '2026-12-14T10:30:00Z', '2026-12-14T10:45:00Z')).toEqual([
            ['2026-12-14T10:00:00.000Z', '2026-12-14T12:00:00.000Z']
        ])
    })

    it('starts twice where the clock shows the time twice, and at the jump where it skips it', () => {
        // New York fell back on 1 November 2026 at 02:00, and springs forward on 14 March 2027.
        expect(
            spans('30 1 1 11 *', '10m', '2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z', 'America/New_York')
        ).toEqual([
            ['2026-11-01T05:30:00.000Z', '2026-11-01T05:40:00.000Z'],
            ['2026-11-01T06:30:00.000Z', '2026-11-01T06:40:00.000Z']
        ])
        expect(
            spans('30 2 14 3 *', '10m', '2027-03-14T00:00:00Z', '2027-03-15T00:00:00Z', 'America/New_York')
        ).toEqual([['2027-03-14T07:00:00.000Z', '2027-03-14T07:10:00.000Z']])
    })

    it('says nothing is known of what cannot be read, which is not the same as never', () => {
        const from = at('2026-12-14T00:00:00Z')
        const to = at('2026-12-15T00:00:00Z')
        for (const window of [
            { cron: 'weekends', duration: '1h' },
            { cron: '0 0 * * MON', duration: 'long' },
            { cron: '0 0 * * MON', duration: '30d' },
            { cron: '0 0 * * MON', duration: '1h', timezone: 'Mars/Olympus' }
        ]) {
            expect(recurringFreezeSpans(window, 'UTC', from, to)).toBeUndefined()
        }
        expect(recurringFreezeSpans({ cron: '0 0 30 2 *', duration: '1h' }, 'UTC', from, to)).toBeUndefined()
        expect(recurringFreezeSpans({ cron: '0 0 1 1 *', duration: '1h' }, 'UTC', from, to)).toEqual([])
    })
})
