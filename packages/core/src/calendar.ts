// SPDX-License-Identifier: Apache-2.0

import type { Environment } from '@grantgate/config-model'
import { LIMITS } from '@grantgate/config-model'
import { businessHoursAt } from './business-hours.ts'
import { fixedDateFreezeAt } from './fixed-date-freeze.ts'
import { freezeDateBounds } from './freeze-date-bounds.ts'
import { recurringFreezeAt } from './recurring-freeze.ts'

type Policies = Environment['policies']

export interface CalendarState {
    frozen: boolean
    /** The reason of the active window that ends last. */
    freezeReason: string | null
    /** When the active window that ends last ends. */
    freezeEndsAt: Date | null
    /** Null when the environment has no business hours. */
    withinBusinessHours: boolean | null
    /** What a run outside business hours needs, null when the environment has no business hours. */
    outsideHoursPolicy: NonNullable<Policies['businessHours']>['outside'] | null
    /**
     * Milliseconds. This state holds for every instant from `validFrom`, inclusive, to `validUntil`,
     * exclusive: the first instant at which the answer may differ. A freeze starts on a minute, so
     * between them lie only the ends of freezes and the bounds of freeze dates.
     */
    validFrom: number
    validUntil: number
}

export type CalendarOutcome = { kind: 'unavailable' } | { kind: 'known'; state: CalendarState }

const minuteMs = 60_000
const UNAVAILABLE = { kind: 'unavailable' } as const

/**
 * The calendar state of an environment's policies at `now` (.plan/12 §15.1, §15.2): freeze windows and
 * dates, and business hours in each schedule's zone or else the project's, read in UTC when the project
 * sets none. `validFrom` and `validUntil` bound the time for which the same answer holds, so a later
 * check, by a database's own clock, can confirm a run is still admitted. Anything that cannot be
 * evaluated is `unavailable`, never clear.
 */
export function calendarAt(
    environment: Environment | null,
    now: Date,
    projectTimezone: string | undefined
): CalendarOutcome {
    let at: number
    try {
        at = Date.prototype.getTime.call(now)
    } catch {
        return UNAVAILABLE
    }
    if (!Number.isFinite(at)) return UNAVAILABLE
    const policies = environment?.policies
    const dates = policies?.freezeDates ?? []
    const windows = policies?.freeze ?? []
    // Read from validated configuration only: more windows than it allows, or none it could read, is unknown.
    if (
        !Array.isArray(dates) ||
        !Array.isArray(windows) ||
        dates.length > LIMITS.freezeDates ||
        windows.length > LIMITS.freeze
    )
        return UNAVAILABLE

    // Every zone's clock runs a whole number of minutes from UTC, so a minute of one is a minute of all.
    const minute = Math.floor(at / minuteMs) * minuteMs
    let validFrom = minute
    let validUntil = minute + minuteMs
    // A boundary before now counts from when a clock that is behind has passed it.
    const passed = (boundary: number) => {
        if (boundary <= at) validFrom = Math.max(validFrom, boundary)
        else validUntil = Math.min(validUntil, boundary)
    }
    let frozen = false
    let freezeReason: string | null = null
    let freezeEndsAt: Date | null = null
    const active = (reason: string, end: number) => {
        frozen = true
        if (freezeEndsAt === null || end >= freezeEndsAt.getTime()) {
            freezeEndsAt = new Date(end)
            freezeReason = reason
        }
        validUntil = Math.min(validUntil, end)
    }

    for (const window of dates) {
        const bounds = window && freezeDateBounds(window.start, window.end)
        if (!bounds || typeof window.reason !== 'string') return UNAVAILABLE
        passed(bounds.startMs)
        passed(bounds.endMs)
        if (fixedDateFreezeAt([window], now).kind === 'active') active(window.reason, bounds.endMs)
    }
    for (const window of windows) {
        if (!window || typeof window.reason !== 'string') return UNAVAILABLE
        const current = recurringFreezeAt([window], now, projectTimezone ?? 'UTC')
        if (current.kind === 'unavailable') return UNAVAILABLE
        if (current.kind === 'active') active(window.reason, current.endsAt.getTime())
        // A freeze starts on a minute, so one that is not active now ended since this minute began only
        // if it was active at the minute's start.
        else if (at > minute) {
            const earlier = recurringFreezeAt([window], new Date(minute), projectTimezone ?? 'UTC')
            if (earlier.kind === 'unavailable') return UNAVAILABLE
            if (earlier.kind === 'active') passed(earlier.endsAt.getTime())
        }
    }

    const hours = businessHoursAt(policies?.businessHours ?? null, now, projectTimezone)
    if (hours.kind === 'unavailable') return UNAVAILABLE

    return {
        kind: 'known',
        state: {
            frozen,
            freezeReason,
            freezeEndsAt,
            withinBusinessHours: policies?.businessHours ? hours.kind === 'inside' : null,
            outsideHoursPolicy: policies?.businessHours ? policies.businessHours.outside : null,
            validFrom,
            validUntil
        }
    }
}
