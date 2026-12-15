// SPDX-License-Identifier: Apache-2.0

import { LIMITS } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import { utcRecurringFreezeAt } from './utc-recurring-freeze.ts'

const evaluate = (windows: Parameters<typeof utcRecurringFreezeAt>[0], instant: Date) =>
    utcRecurringFreezeAt(windows, instant, 'UTC')

const freeze = { cron: '0 18 * * FRI', duration: '62h' }
const at = (value: string) => new Date(value)

describe('utcRecurringFreezeAt', () => {
    it('includes the start and excludes the exact end across days', () => {
        const end = at('2026-12-14T08:00:00Z')
        expect(evaluate([freeze], at('2026-12-11T17:59:59.999Z'))).toEqual({ kind: 'inactive' })
        expect(evaluate([freeze], at('2026-12-11T18:00:00Z'))).toEqual({
            kind: 'active',
            endsAt: end
        })
        expect(evaluate([freeze], new Date(end.getTime() - 1))).toEqual({
            kind: 'active',
            endsAt: end
        })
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

    it('honors an explicit UTC override and refuses unsupported schedules even after an active match', () => {
        const now = at('2026-12-11T18:00:00Z')
        expect(utcRecurringFreezeAt([freeze], now, 'America/New_York')).toEqual({ kind: 'unavailable' })
        expect(utcRecurringFreezeAt([{ ...freeze, timezone: 'UTC' }], now, 'America/New_York').kind).toBe(
            'active'
        )
        for (const invalid of [
            { ...freeze, timezone: 'Asia/Bangkok' },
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
        expect(utcRecurringFreezeAt([freeze], now, null)).toEqual({ kind: 'unavailable' })
        expect(utcRecurringFreezeAt([freeze], now, 'Etc/UTC')).toEqual(evaluate([freeze], now))
        expect(utcRecurringFreezeAt([{ ...freeze, timezone: 'Etc/UTC' }], now, null)).toEqual(
            evaluate([freeze], now)
        )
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
        ).toEqual({ kind: 'inactive' })
        expect(
            evaluate(
                Array.from({ length: LIMITS.freeze + 1 }, () => sparse),
                july
            )
        ).toEqual({ kind: 'unavailable' })
        expect(evaluate([{ ...freeze, duration: '59s' }], july)).toEqual({ kind: 'unavailable' })
    })
})
