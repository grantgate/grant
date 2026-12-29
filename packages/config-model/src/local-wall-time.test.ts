// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { localCalendar } from './local-calendar.ts'
import { wallTimesIn } from './local-wall-time.ts'

const at = (value: string) => Date.parse(value)
/** The wall times of a zone, or undefined for a zone that cannot be projected. */
const wallTimesInZone = (zone: string) => {
    const project = localCalendar(zone)
    return project && wallTimesIn(project)
}

describe('wallTimesIn', () => {
    it('finds the instant of an ordinary wall time in a zone with a whole-hour offset', () => {
        expect(wallTimesInZone('America/New_York')?.('2026-12-11', 18 * 60)).toEqual({
            first: at('2026-12-11T23:00:00Z'),
            last: at('2026-12-11T23:00:00Z')
        })
    })

    it('starts a wall time the clock skips when it jumps past it', () => {
        expect(wallTimesInZone('America/New_York')?.('2026-03-08', 2 * 60 + 30)).toEqual({
            first: at('2026-03-08T07:00:00Z'),
            last: at('2026-03-08T07:00:00Z')
        })
    })

    it('gives both instants of a wall time the clock repeats', () => {
        expect(wallTimesInZone('America/New_York')?.('2026-11-01', 60 + 30)).toEqual({
            first: at('2026-11-01T05:30:00Z'),
            last: at('2026-11-01T06:30:00Z')
        })
        // Eleven hours ahead of UTC, then ten and a half: a half-hour repeat.
        expect(wallTimesInZone('Australia/Lord_Howe')?.('2026-04-05', 60 + 45)).toEqual({
            first: at('2026-04-04T14:45:00Z'),
            last: at('2026-04-04T15:15:00Z')
        })
    })

    it('keeps a fractional-hour offset and refuses what it cannot place', () => {
        expect(wallTimesInZone('Asia/Kathmandu')?.('2026-12-11', 9 * 60)?.first).toBe(
            at('2026-12-11T03:15:00Z')
        )
        expect(wallTimesInZone('Invalid/Zone')).toBeUndefined()
        const york = wallTimesInZone('America/New_York')
        expect(york?.('2026-2-11', 0)).toBeUndefined()
        expect(york?.('2026-02-30', 0)).toBeUndefined()
        expect(york?.('2026-12-11', 1440)).toBeUndefined()
        expect(york?.('2026-12-11', 1.5)).toBeUndefined()
    })
})
