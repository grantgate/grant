// SPDX-License-Identifier: Apache-2.0
// What a calendar draws is what a run is judged by: `recurringFreezeSpans` against `recurringFreezeAt`.

import { recurringFreezeSpans } from '@grantgate/config-model'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { recurringFreezeAt } from './recurring-freeze.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR

/** Zones that change their clocks, by an hour and by half of one, and two that do not. */
const zones = ['UTC', 'Asia/Bangkok', 'America/New_York', 'Europe/London', 'Australia/Lord_Howe'] as const
const crons = [
    '0 18 * * FRI',
    '30 1 * * SUN',
    '15 2 * * *',
    '0 0,12 * * MON',
    '*/20 1-2 * * SUN',
    '0 0 1 * *'
]
const durations = ['1m', '30m', '1h', '90m', '25h', '62h', '14d']
/** Days on which some zone above changes its clock, and one on which none does. */
const around = [
    '2026-10-04',
    '2026-10-25',
    '2026-11-01',
    '2027-03-14',
    '2027-03-28',
    '2027-04-04',
    '2026-12-14'
]

describe('recurringFreezeSpans and recurringFreezeAt', () => {
    // Slower than the default allows on a busy machine: each of the runs walks days of a zone's clock.
    it('say the same of every instant', { timeout: 60_000 }, () => {
        fc.assert(
            fc.property(
                fc.constantFrom(...crons),
                fc.constantFrom(...durations),
                fc.constantFrom(...zones),
                fc.constantFrom(...around),
                fc.integer({ min: -2 * DAY, max: 3 * DAY }),
                (cron, duration, zone, day, offset) => {
                    const now = Date.parse(`${day}T00:00:00Z`) + offset
                    const spans = recurringFreezeSpans({ cron, duration }, zone, now - DAY, now + DAY)
                    const judged = recurringFreezeAt([{ cron, duration }], new Date(now), zone)
                    const span = spans?.find(({ start, end }) => start <= now && now < end)

                    expect(spans).toBeDefined()
                    expect(judged.kind).toBe(span ? 'active' : 'inactive')
                    if (judged.kind === 'active')
                        expect(judged.endsAt.getTime()).toBeLessThanOrEqual(span?.end ?? 0)
                }
            ),
            { numRuns: 1500 }
        )
    })

    it('say the same at the edges of what is listed', () => {
        for (const zone of zones) {
            for (const cron of crons) {
                const from = Date.parse('2026-10-30T00:00:00Z')
                const spans =
                    recurringFreezeSpans({ cron, duration: '90m' }, zone, from, from + 4 * DAY) ?? []
                for (const { start, end } of spans) {
                    const judged = (at: number) =>
                        recurringFreezeAt([{ cron, duration: '90m' }], new Date(at), zone).kind

                    expect(judged(start), `${cron} ${zone} ${new Date(start).toISOString()}`).toBe('active')
                    expect(judged(start - 1)).toBe('inactive')
                    expect(judged(end - 1)).toBe('active')
                    expect(judged(end)).toBe('inactive')
                }
            }
        }
    })
})
