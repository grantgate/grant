// SPDX-License-Identifier: Apache-2.0

import { type Environment, LIMITS } from '@grantgate/config-model'
import { describe, expect, it } from 'vitest'
import { calendarAt } from './calendar.ts'

type Policies = Environment['policies']
const at = (value: string) => new Date(value)
const ms = (value: string) => Date.parse(value)
const unavailable = { kind: 'unavailable' }
const environment = (policies: Partial<Policies> = {}): Environment =>
    ({
        id: 'production',
        name: 'Production',
        policies: { freeze: [], freezeDates: [], ...policies }
    }) as Environment
const weekend = { id: 'weekend', cron: '0 18 * * FRI', duration: '62h', reason: 'Weekend freeze' }

describe('calendarAt', () => {
    it('is clear without an environment or policies, for the rest of the minute', () => {
        const expected = {
            kind: 'known',
            state: {
                frozen: false,
                freezeReason: null,
                freezeEndsAt: null,
                withinBusinessHours: null,
                outsideHoursPolicy: null,
                validFrom: ms('2026-12-15T10:22:00Z'),
                validUntil: ms('2026-12-15T10:23:00Z')
            }
        }
        expect(calendarAt(null, at('2026-12-15T10:22:37.5Z'), undefined)).toEqual(expected)
        expect(calendarAt(environment(), at('2026-12-15T10:22:37.5Z'), 'Asia/Bangkok')).toEqual(expected)
    })

    it('reports the freeze window that ends last, with its reason', () => {
        const fixed = environment({
            freezeDates: [
                {
                    id: 'short',
                    start: '2026-12-15T10:00:00Z',
                    end: '2026-12-15T11:00:00Z',
                    reason: 'Database work'
                },
                {
                    id: 'long',
                    start: '2026-12-15T09:00:00Z',
                    end: '2026-12-15T12:00:00Z',
                    reason: 'Maintenance'
                }
            ]
        })
        expect(calendarAt(fixed, at('2026-12-15T10:22:37Z'), undefined)).toMatchObject({
            kind: 'known',
            state: { frozen: true, freezeReason: 'Maintenance', freezeEndsAt: at('2026-12-15T12:00:00Z') }
        })
        const recurring = environment({
            freeze: [weekend, { id: 'restart', cron: '0 10 * * *', duration: '90s', reason: 'Restart' }]
        })
        expect(calendarAt(recurring, at('2026-12-11T18:30:00Z'), undefined)).toMatchObject({
            state: { frozen: true, freezeReason: 'Weekend freeze', freezeEndsAt: at('2026-12-14T08:00:00Z') }
        })
        expect(calendarAt(recurring, at('2026-12-15T10:00:30Z'), undefined)).toMatchObject({
            state: { frozen: true, freezeReason: 'Restart', freezeEndsAt: at('2026-12-15T10:01:30Z') }
        })
        // Tuesday 10:02 UTC: the daily restart ended at 10:01:30 and the weekend freeze is long over.
        expect(calendarAt(recurring, at('2026-12-15T10:02:00Z'), undefined)).toMatchObject({
            state: { frozen: false, freezeReason: null, freezeEndsAt: null }
        })
    })

    it('reads recurring windows in the project zone, and in UTC when the project has none', () => {
        const freeze = environment({ freeze: [weekend] })
        // Friday 18:00 in Bangkok is 11:00 UTC: an hour before it the project is still clear in UTC.
        expect(calendarAt(freeze, at('2026-12-11T11:30:00Z'), 'Asia/Bangkok')).toMatchObject({
            state: { frozen: true, freezeEndsAt: at('2026-12-14T01:00:00Z') }
        })
        expect(calendarAt(freeze, at('2026-12-11T11:30:00Z'), undefined)).toMatchObject({
            state: { frozen: false }
        })
        // A window's own zone comes first.
        const own = environment({ freeze: [{ ...weekend, timezone: 'UTC' }] })
        expect(calendarAt(own, at('2026-12-11T11:30:00Z'), 'Asia/Bangkok')).toMatchObject({
            state: { frozen: false }
        })
        expect(calendarAt(freeze, at('2026-12-11T11:30:00Z'), 'Mars/Olympus')).toEqual(unavailable)
    })

    it('holds from the last fixed-date boundary passed until the next one', () => {
        const starting = environment({
            freezeDates: [
                {
                    id: 'soon',
                    start: '2026-12-15T10:22:50Z',
                    end: '2026-12-15T11:00:00Z',
                    reason: 'Maintenance'
                }
            ]
        })
        expect(calendarAt(starting, at('2026-12-15T10:22:37Z'), undefined)).toMatchObject({
            state: {
                frozen: false,
                validFrom: ms('2026-12-15T10:22:00Z'),
                validUntil: ms('2026-12-15T10:22:50Z')
            }
        })
        expect(calendarAt(starting, at('2026-12-15T10:22:50Z'), undefined)).toMatchObject({
            state: {
                frozen: true,
                freezeReason: 'Maintenance',
                validFrom: ms('2026-12-15T10:22:50Z'),
                validUntil: ms('2026-12-15T10:23:00Z')
            }
        })
    })

    it('holds until a recurring window ends inside the minute, and from one that ended', () => {
        // A restart on every odd minute that lasts 90 seconds: 10:21 ended at 10:22:30.
        const restart = { id: 'restart', cron: '1-59/2 * * * *', duration: '1m30s', reason: 'Restart' }
        const restarting = environment({ freeze: [restart] })
        expect(calendarAt(restarting, at('2026-12-15T10:22:10Z'), undefined)).toMatchObject({
            state: {
                frozen: true,
                freezeEndsAt: at('2026-12-15T10:22:30Z'),
                validFrom: ms('2026-12-15T10:22:00Z'),
                validUntil: ms('2026-12-15T10:22:30Z')
            }
        })
        expect(calendarAt(restarting, at('2026-12-15T10:22:29.999Z'), undefined)).toMatchObject({
            state: { frozen: true, validUntil: ms('2026-12-15T10:22:30Z') }
        })
        // Not frozen at 10:22:30: the same answer holds from that boundary until the next minute.
        expect(calendarAt(restarting, at('2026-12-15T10:22:30Z'), undefined)).toMatchObject({
            state: {
                frozen: false,
                validFrom: ms('2026-12-15T10:22:30Z'),
                validUntil: ms('2026-12-15T10:23:00Z')
            }
        })
        expect(calendarAt(restarting, at('2026-12-15T10:22:59Z'), undefined)).toMatchObject({
            state: {
                frozen: false,
                validFrom: ms('2026-12-15T10:22:30Z'),
                validUntil: ms('2026-12-15T10:23:00Z')
            }
        })
        // A freeze shorter than the configuration allows is not a clear environment.
        expect(
            calendarAt(
                environment({ freeze: [{ ...restart, duration: '45s' }] }),
                at('2026-12-15T10:22:59Z'),
                undefined
            )
        ).toEqual(unavailable)
    })

    it('reads business hours in the schedule or project zone', () => {
        const schedule: NonNullable<Policies['businessHours']> = {
            days: { tue: [['09:00', '18:00']] },
            holidays: [],
            outside: 'require_approval'
        }
        const hours = environment({ businessHours: { ...schedule, timezone: 'Asia/Bangkok' } })
        // 10:22 UTC is 17:22 in Bangkok on a Tuesday, and 11:22 UTC is 18:22.
        expect(calendarAt(hours, at('2026-12-15T10:22:37Z'), 'UTC')).toMatchObject({
            state: { withinBusinessHours: true, outsideHoursPolicy: 'require_approval', frozen: false }
        })
        expect(calendarAt(hours, at('2026-12-15T11:22:37Z'), 'UTC')).toMatchObject({
            state: { withinBusinessHours: false, outsideHoursPolicy: 'require_approval' }
        })
        // A schedule without a zone of its own takes the project's, or UTC when the project has none.
        const inherited = environment({ businessHours: schedule })
        expect(calendarAt(inherited, at('2026-12-15T11:22:37Z'), 'Asia/Bangkok')).toMatchObject({
            state: { withinBusinessHours: false }
        })
        expect(calendarAt(inherited, at('2026-12-15T11:22:37Z'), undefined)).toMatchObject({
            state: { withinBusinessHours: true }
        })
        expect(calendarAt(inherited, at('2026-12-15T11:22:37Z'), 'Mars/Olympus')).toEqual(unavailable)
        expect(calendarAt(environment(), at('2026-12-15T10:22:37Z'), 'Asia/Bangkok')).toMatchObject({
            state: { withinBusinessHours: null, outsideHoursPolicy: null }
        })
    })

    it('is unavailable when any policy cannot be evaluated, even if another one freezes', () => {
        const now = at('2026-12-11T18:30:00Z')
        expect(
            calendarAt(
                environment({
                    freeze: [weekend, { id: 'legacy', cron: '0 0 31 FEB *', duration: '1h', reason: 'Never' }]
                }),
                now,
                undefined
            )
        ).toEqual(unavailable)
        expect(
            calendarAt(environment({ freeze: [{ ...weekend, timezone: 'Mars/Olympus' }] }), now, undefined)
        ).toEqual(unavailable)
        const valid = {
            id: 'valid',
            start: '2026-12-11T10:00:00Z',
            end: '2026-12-12T10:00:00Z',
            reason: 'Ok'
        }
        expect(
            calendarAt(
                environment({ freezeDates: [valid, { ...valid, id: 'bad', end: 'x' }] }),
                now,
                undefined
            )
        ).toEqual(unavailable)
        expect(
            calendarAt(
                environment({ freezeDates: [{ ...valid, reason: undefined as never }] }),
                now,
                undefined
            )
        ).toEqual(unavailable)
        expect(
            calendarAt(
                environment({
                    businessHours: { timezone: 'Invalid/Zone', days: {}, holidays: [], outside: 'block' }
                }),
                now,
                undefined
            )
        ).toEqual(unavailable)
        // More windows than configuration allows, or a shape it never writes, is unknown.
        const many = Array.from({ length: LIMITS.freeze + 1 }, (_, index) => ({
            ...weekend,
            id: `w${index}`
        }))
        expect(calendarAt(environment({ freeze: many }), now, undefined)).toEqual(unavailable)
        expect(
            calendarAt(environment({ freezeDates: [], ...({ freeze: {} } as object) }), now, undefined)
        ).toEqual(unavailable)
        expect(calendarAt(environment(), new Date(NaN), undefined)).toEqual(unavailable)
        expect(calendarAt(null, new Date(NaN), undefined)).toEqual(unavailable)
    })
})
