// SPDX-License-Identifier: Apache-2.0

import type { Environment } from '@grantgate/config-model'

type Schedule = NonNullable<Environment['policies']['businessHours']>
export type BusinessHoursOutcome =
    | { kind: 'inside' }
    | { kind: 'unavailable' }
    | { kind: 'outside'; policy: Schedule['outside'] }

const weekdays = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const

/** Evaluate a validated schedule against local wall time. Both occurrences of a repeated hour match. */
export function businessHoursAt(
    schedule: Schedule | null,
    now: Date,
    projectTimezone?: string
): BusinessHoursOutcome {
    if (!schedule) return { kind: 'inside' }
    let instant: number
    try {
        instant = Date.prototype.getTime.call(now)
    } catch {
        return { kind: 'unavailable' }
    }
    if (!Number.isFinite(instant)) return { kind: 'unavailable' }

    try {
        const parts = new Intl.DateTimeFormat('en-GB', {
            timeZone: schedule.timezone ?? projectTimezone ?? 'UTC',
            calendar: 'gregory',
            numberingSystem: 'latn',
            weekday: 'short',
            year: 'numeric',
            era: 'short',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23'
        }).formatToParts(instant)
        const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value
        const weekday = weekdays.find((day) => day === part('weekday')?.toLowerCase())
        const year = part('year')
        if (part('era') !== 'AD' || !year || !/^\d{1,4}$/.test(year)) return { kind: 'unavailable' }
        const month = part('month')
        const day = part('day')
        const hour = part('hour')
        const minute = part('minute')
        if (!weekday || !month || !day || !hour || !minute) return { kind: 'unavailable' }
        const date = `${year.padStart(4, '0')}-${month}-${day}`
        const time = `${hour}:${minute}`
        if (
            !schedule.holidays.includes(date) &&
            schedule.days[weekday]?.some(([from, to]) => from <= time && time < to)
        ) {
            return { kind: 'inside' }
        }
        return { kind: 'outside', policy: schedule.outside }
    } catch (error) {
        if (error instanceof RangeError) return { kind: 'unavailable' }
        throw error
    }
}
