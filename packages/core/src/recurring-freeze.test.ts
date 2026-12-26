// SPDX-License-Identifier: Apache-2.0

import { compileCron, LIMITS } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import { localCalendar } from './local-calendar.ts'
import { recurringFreezeAt } from './recurring-freeze.ts'

type Windows = Parameters<typeof recurringFreezeAt>[0]

const freeze = { cron: '0 18 * * FRI', duration: '62h' }
const at = (value: string) => new Date(value)
/** Windows that inherit the project's time zone, which here is UTC. */
const evaluate = (windows: Windows, instant: Date) => recurringFreezeAt(windows, instant, 'UTC')
const inZone = (zone: string, cron: string, duration: string, instant: Date) =>
    recurringFreezeAt([{ cron, duration }], instant, zone)

describe('recurringFreezeAt', () => {
    it('includes the start and excludes the exact end across days', () => {
        const end = at('2026-12-14T08:00:00Z')
        expect(evaluate([freeze], at('2026-12-11T17:59:59.999Z'))).toEqual({ kind: 'inactive' })
        expect(evaluate([freeze], at('2026-12-11T18:00:00Z'))).toEqual({ kind: 'active', endsAt: end })
        expect(evaluate([freeze], new Date(end.getTime() - 1))).toEqual({ kind: 'active', endsAt: end })
        expect(evaluate([freeze], end)).toEqual({ kind: 'inactive' })
    })

    it('uses the latest occurrence per schedule and latest end among active schedules', () => {
        const everyMinute = { cron: '* * * * *', duration: '1m500ms' }
        const now = at('2026-12-12T10:22:05Z')
        expect(evaluate([everyMinute], now)).toEqual({
            kind: 'active',
            endsAt: at('2026-12-12T10:23:00.500Z')
        })
        expect(evaluate([everyMinute, freeze], now)).toEqual({
            kind: 'active',
            endsAt: at('2026-12-14T08:00:00Z')
        })
    })

    it('can scan the full supported duration without accepting older occurrences', () => {
        const long = { cron: '0 0 1 JAN *', duration: '14d' }
        expect(evaluate([long], at('2027-01-14T23:59:59.999Z'))).toEqual({
            kind: 'active',
            endsAt: at('2027-01-15T00:00:00Z')
        })
        expect(evaluate([long], at('2027-01-15T00:00:00Z'))).toEqual({ kind: 'inactive' })
    })

    it('honors an explicit time zone over the project one and refuses what it cannot evaluate', () => {
        const now = at('2026-12-11T18:00:00Z')
        expect(recurringFreezeAt([freeze], now, 'America/New_York').kind).toBe('inactive')
        expect(recurringFreezeAt([{ ...freeze, timezone: 'UTC' }], now, 'America/New_York').kind).toBe(
            'active'
        )
        for (const invalid of [
            { ...freeze, timezone: 'Mars/Olympus' },
            { ...freeze, cron: '0 0 31 FEB *' },
            { ...freeze, duration: '15d' }
        ]) {
            expect(evaluate([freeze, invalid], now)).toEqual({ kind: 'unavailable' })
        }
        expect(evaluate([], now)).toEqual({ kind: 'inactive' })
        expect(evaluate([], new Date(NaN))).toEqual({ kind: 'unavailable' })
    })

    it('requires a resolved zone for inherited schedules and recognizes UTC aliases', () => {
        const now = at('2026-12-11T18:00:00Z')
        expect(recurringFreezeAt([freeze], now, null)).toEqual({ kind: 'unavailable' })
        expect(recurringFreezeAt([freeze], now, 'Etc/UTC')).toEqual(evaluate([freeze], now))
        expect(recurringFreezeAt([{ ...freeze, timezone: 'Etc/UTC' }], now, null)).toEqual(
            evaluate([freeze], now)
        )
    })

    it('starts each occurrence at its wall time in the zone', () => {
        // Friday 18:00 in New York is 23:00 UTC in December.
        expect(inZone('America/New_York', '0 18 * * FRI', '62h', at('2026-12-11T22:59:59.999Z'))).toEqual({
            kind: 'inactive'
        })
        expect(inZone('America/New_York', '0 18 * * FRI', '62h', at('2026-12-11T23:00:00Z'))).toEqual({
            kind: 'active',
            endsAt: at('2026-12-14T13:00:00Z')
        })
        // 09:00 in Kathmandu is 03:15 UTC.
        expect(inZone('Asia/Kathmandu', '0 9 * * *', '1h', at('2026-12-11T03:15:00Z'))).toEqual({
            kind: 'active',
            endsAt: at('2026-12-11T04:15:00Z')
        })
        // The zone decides which date it is: 23:30 UTC on Thursday is already Friday there.
        expect(inZone('Asia/Bangkok', '30 6 * * FRI', '1h', at('2026-12-10T23:30:00Z'))).toEqual({
            kind: 'active',
            endsAt: at('2026-12-11T00:30:00Z')
        })
    })

    it('starts a wall time the clock skips when it jumps past it', () => {
        // New York leaves 02:30 out on 2026-03-08: the clock jumps from 02:00 to 03:00 at 07:00 UTC.
        expect(inZone('America/New_York', '30 2 * * *', '1h', at('2026-03-08T06:59:59.999Z'))).toEqual({
            kind: 'inactive'
        })
        expect(inZone('America/New_York', '30 2 * * *', '1h', at('2026-03-08T07:00:00Z'))).toEqual({
            kind: 'active',
            endsAt: at('2026-03-08T08:00:00Z')
        })
        // Lord Howe jumps half an hour, at 15:30 UTC the day before.
        expect(inZone('Australia/Lord_Howe', '10 2 * * *', '30m', at('2026-10-03T15:29:59.999Z'))).toEqual({
            kind: 'inactive'
        })
        expect(inZone('Australia/Lord_Howe', '10 2 * * *', '30m', at('2026-10-03T15:30:00Z'))).toEqual({
            kind: 'active',
            endsAt: at('2026-10-03T16:00:00Z')
        })
        expect(inZone('Australia/Lord_Howe', '10 2 * * *', '30m', at('2026-10-03T16:00:00Z'))).toEqual({
            kind: 'inactive'
        })
    })

    it('occurs at both instants of a wall time the clock repeats', () => {
        // 01:30 on 2026-11-01 happens at 05:30 and 06:30 UTC in New York. Each is a start.
        const schedule = inZone.bind(null, 'America/New_York', '30 1 * * *', '30m')
        const inactive = { kind: 'inactive' }
        expect(schedule(at('2026-11-01T05:29:59.999Z'))).toEqual(inactive)
        expect(schedule(at('2026-11-01T05:30:00Z'))).toEqual({
            kind: 'active',
            endsAt: at('2026-11-01T06:00:00Z')
        })
        expect(schedule(at('2026-11-01T06:00:00Z'))).toEqual(inactive)
        expect(schedule(at('2026-11-01T06:29:59.999Z'))).toEqual(inactive)
        expect(schedule(at('2026-11-01T06:30:00Z'))).toEqual({
            kind: 'active',
            endsAt: at('2026-11-01T07:00:00Z')
        })
        expect(schedule(at('2026-11-01T07:00:00Z'))).toEqual(inactive)
    })

    it('finds the latest start among wall times the clock has read twice', () => {
        // At the second 01:48, 01:45 has read twice (05:45 and 06:45 UTC) and 01:50 once (05:50 UTC).
        expect(inZone('America/New_York', '45,50 1 * * *', '30m', at('2026-11-01T06:48:00Z'))).toEqual({
            kind: 'active',
            endsAt: at('2026-11-01T07:15:00Z')
        })
        // At the second 01:10 the clock is behind both times: the latest start is 01:50 at 05:50 UTC.
        expect(inZone('America/New_York', '45,50 1 * * *', '30m', at('2026-11-01T06:10:00Z'))).toEqual({
            kind: 'active',
            endsAt: at('2026-11-01T06:20:00Z')
        })
        expect(inZone('America/New_York', '45,50 1 * * *', '30m', at('2026-11-01T06:20:00Z'))).toEqual({
            kind: 'inactive'
        })
        // 02:10 was not shown before the fall back: it has not begun at the second 01:10.
        expect(inZone('America/New_York', '10 2,3 * * *', '30m', at('2026-11-01T06:10:00Z'))).toEqual({
            kind: 'inactive'
        })
    })

    it('checks supported calendar and schedule limits without hiding a known early match', () => {
        const now = at('0001-01-01T00:00:00Z')
        expect(evaluate([{ cron: '* * * * *', duration: '2m' }], now)).toEqual({
            kind: 'active',
            endsAt: at('0001-01-01T00:02:00Z')
        })
        expect(evaluate([freeze], now)).toEqual({ kind: 'unavailable' })
        expect(evaluate([{ cron: '59 23 31 DEC *', duration: '2m' }], at('9999-12-31T23:59:00Z'))).toEqual({
            kind: 'unavailable'
        })
        const july = at('2026-07-14T00:00:00Z')
        const sparse = { cron: '0 0 1 JAN *', duration: '14d' }
        expect(
            evaluate(
                Array.from({ length: LIMITS.freeze }, () => sparse),
                july
            )
        ).toEqual({
            kind: 'inactive'
        })
        expect(
            evaluate(
                Array.from({ length: LIMITS.freeze + 1 }, () => sparse),
                july
            )
        ).toEqual({
            kind: 'unavailable'
        })
        expect(evaluate([{ ...freeze, duration: '59s' }], july)).toEqual({ kind: 'unavailable' })
    })

    it('finds a start of the previous local date in a zone behind UTC', () => {
        // Tuesday 02:00 in New York is 07:00 UTC: Monday 20:00 began at 01:00 UTC and runs seven hours.
        const evening = inZone.bind(null, 'America/New_York', '0 20 * * *', '7h')
        expect(evening(at('2026-12-15T06:59:59.999Z'))).toEqual({
            kind: 'active',
            endsAt: at('2026-12-15T08:00:00Z')
        })
        expect(evening(at('2026-12-15T08:00:00Z'))).toEqual({ kind: 'inactive' })
        // 23:30 in Honolulu, ten hours behind UTC, is 09:30 UTC the next day.
        expect(inZone('Pacific/Honolulu', '30 23 * * *', '14h', at('2026-12-15T09:30:00Z'))).toEqual({
            kind: 'active',
            endsAt: at('2026-12-15T23:30:00Z')
        })
    })

    it('takes the latest start even when the clock has read a later time once', () => {
        // Lord Howe falls back half an hour at 15:00 UTC on 2027-04-03. At 15:03 the clock reads 01:33,
        // but 01:56 (14:56 UTC) is the latest start: the half-hour repeat has only reached 01:33 again.
        expect(inZone('Australia/Lord_Howe', '*/7 1-3 * * *', '47m', at('2027-04-03T15:03:14.737Z'))).toEqual(
            {
                kind: 'active',
                endsAt: at('2027-04-03T15:43:00Z')
            }
        )
    })

    it('keeps an active freeze when a rollback revisits the previous local date', () => {
        const freeze = inZone.bind(null, 'Antarctica/Casey', '0 0 * * FRI', '4h')
        expect(freeze(at('2010-03-04T15:00:00Z'))).toEqual({
            kind: 'active',
            endsAt: at('2010-03-04T17:00:00Z')
        })
        expect(freeze(at('2010-03-04T16:00:00Z'))).toEqual({
            kind: 'active',
            endsAt: at('2010-03-04T20:00:00Z')
        })
    })

    it('compares starts from both dates by instant, not date order', () => {
        // Friday 00:45 has occurred once; Thursday 23:45 has since occurred a second time.
        expect(inZone('Antarctica/Casey', '45 0,23 * * *', '4h', at('2010-03-04T15:50:00Z'))).toEqual({
            kind: 'active',
            endsAt: at('2010-03-04T19:45:00Z')
        })
    })

    it.each([
        ['Etc/GMT-7', '0001-01-01T18:00:00Z', '0001-01-01T19:00:00Z'],
        ['Etc/GMT+5', '0001-01-02T05:00:00Z', '0001-01-02T07:00:00Z']
    ])('keeps a known start near the calendar boundary in %s', (zone, now, end) => {
        expect(inZone(zone, '0 0 * * *', '2h', at(now))).toEqual({ kind: 'active', endsAt: at(end) })
    })

    // Slow by nature: every minute back, in every zone. A busy runner has taken 50 s over it.
    it('agrees with a minute-by-minute reading of each zone', { timeout: 120_000 }, () => {
        // An independent check: project every minute back from now in the zone itself, and take the
        // latest minute whose wall time the cron matches, or that the clock skipped over.
        const zones = [
            'UTC',
            'America/New_York',
            'Europe/Berlin',
            'Australia/Lord_Howe',
            'Asia/Kathmandu',
            'Pacific/Chatham',
            'America/Santiago',
            'Africa/Casablanca',
            'Antarctica/Troll',
            'Asia/Bangkok',
            'America/Los_Angeles',
            'Pacific/Honolulu',
            'Pacific/Pago_Pago'
        ]
        const crons = [
            '* * * * *',
            '30 1 * * *',
            '10,50 2 * * *',
            '0 18 * * FRI',
            '*/7 1-3 * * *',
            '0 0 29 FEB *',
            '15 2 * * SUN',
            '30 23 * * *',
            '0 20 * * *',
            '45 23,0 * * *'
        ]
        let seed = 20261215
        const random = () => {
            seed = (seed * 1103515245 + 12345) % 2147483648
            return seed / 2147483648
        }
        const base = Date.parse('2026-01-01T00:00:00Z')
        let checked = 0

        for (const zone of zones) {
            const project = localCalendar(zone) as NonNullable<ReturnType<typeof localCalendar>>
            const offset = (instant: number) => {
                const local = project(instant) as NonNullable<ReturnType<typeof project>>
                return Date.parse(`${local.date}T${local.time}:00Z`) - instant
            }
            for (const cron of crons) {
                const matches = compileCron(cron) as NonNullable<ReturnType<typeof compileCron>>
                const wallTime = (instant: number) => {
                    const local = project(instant)
                    return local && Date.parse(`${local.date}T${local.time}:00Z`)
                }

                for (let sample = 0; sample < 3; sample += 1) {
                    const day = base + Math.floor(random() * 730) * 86_400_000
                    let at = day + Math.floor(random() * 1440) * 60_000 + Math.floor(random() * 60_000)
                    if (sample % 2 === 1) {
                        // Around the next change of offset: start an hour before, within three hours.
                        let previous = offset(day)
                        for (let hour = day; hour < day + 200 * 86_400_000; hour += 3_600_000) {
                            if (offset(hour) !== previous) {
                                at = hour - 3_600_000 + Math.floor(random() * 4 * 3_600_000)
                                break
                            }
                            previous = offset(hour)
                        }
                    }
                    const minutes = [5, 47, 90, 420, 840, 1440][Math.floor(random() * 6)] ?? 0
                    const duration = minutes * 60_000
                    let started = -Infinity
                    for (
                        let minute = Math.floor(at / 60_000) * 60_000;
                        minute > at - duration - 3 * 3_600_000;
                    ) {
                        const shown = wallTime(minute) as number
                        const before = wallTime(minute - 60_000) as number
                        for (let skipped = before + 60_000; skipped < shown; skipped += 60_000) {
                            const time = new Date(skipped)
                            if (
                                matches({
                                    minute: time.getUTCMinutes(),
                                    hour: time.getUTCHours(),
                                    day: time.getUTCDate(),
                                    month: time.getUTCMonth() + 1,
                                    weekday: time.getUTCDay()
                                })
                            ) {
                                started = minute
                            }
                        }
                        const local = project(minute) as NonNullable<ReturnType<typeof project>>
                        if (matches(local)) started = minute
                        if (started !== -Infinity) break
                        minute -= 60_000
                    }
                    const actual = recurringFreezeAt(
                        [{ cron, duration: `${duration / 60_000}m` }],
                        new Date(at),
                        zone
                    )
                    const expected =
                        started + duration > at
                            ? { kind: 'active', endsAt: new Date(started + duration) }
                            : { kind: 'inactive' }
                    expect(actual, `${zone} ${cron} at ${new Date(at).toISOString()}`).toEqual(expected)
                    checked += 1
                }
            }
        }
        expect(checked).toBe(zones.length * crons.length * 3)
    })
})
