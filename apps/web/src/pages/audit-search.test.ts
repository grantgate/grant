// SPDX-License-Identifier: Apache-2.0
// The audit list's filters: the address, the API's names, and the reader's own days.
import { afterEach, describe, expect, it } from 'vitest'
import { dayInstant, filterOf, readAuditSearch } from './audit-search.ts'
import { dayOf } from './day-pick.tsx'

const timeZone = process.env.TZ

afterEach(() => {
    if (timeZone === undefined) delete process.env.TZ
    else process.env.TZ = timeZone
})

describe('the audit filters', () => {
    it('keeps the filters the address has, and drops the empty ones', () => {
        expect(readAuditSearch({ project: 'web', action: '', who: 'user:u-1', from: '2026-12-01' })).toEqual({
            project: 'web',
            who: 'user:u-1',
            from: '2026-12-01'
        })
        expect(readAuditSearch({ project: 1, action: ['x'] })).toEqual({})
    })

    it('names the filters as the API does, and a project page always names its project', () => {
        expect(
            filterOf({ project: 'api', who: 'user:u-1', action: 'run.started', from: '2026-12-01' })
        ).toEqual({
            project: 'api',
            actor: 'user:u-1',
            action: 'run.started',
            from: dayInstant('2026-12-01', false)
        })
        expect(filterOf({ project: 'api', from: '2026-12-01' }, 'web')).toMatchObject({ project: 'web' })
        expect(filterOf({ from: '31 June' })).toEqual({ from: '31 June' })
    })

    it('takes from the start of the first day through the end of the last, both included', () => {
        process.env.TZ = 'Europe/Berlin'

        expect(dayOf('2026-03-29')).toEqual({ year: 2026, month: 3, day: 29 })
        expect(dayOf('2026-06-31')).toBeUndefined()
        // The day the clocks went forward has 23 hours: its end is one hour earlier in UTC.
        expect(dayInstant('2026-03-29', false)).toBe('2026-03-28T23:00:00.000Z')
        expect(dayInstant('2026-03-29', true)).toBe('2026-03-29T21:59:59.999Z')
    })

    it('follows a change of zone to another day across the clock change', () => {
        process.env.TZ = 'America/New_York'

        // The day the clocks went back has 25 hours: its end is one hour later in UTC.
        expect(dayInstant('2026-11-01', false)).toBe('2026-11-01T04:00:00.000Z')
        expect(dayInstant('2026-11-01', true)).toBe('2026-11-02T04:59:59.999Z')
    })
})
