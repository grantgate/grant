// SPDX-License-Identifier: Apache-2.0

import type { Environment } from '@grantgate/config-model'
import { localCalendar } from './local-calendar.ts'

type Schedule = NonNullable<Environment['policies']['businessHours']>
export type BusinessHoursOutcome =
    | { kind: 'inside' }
    | { kind: 'unavailable' }
    | { kind: 'outside'; policy: Schedule['outside'] }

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
    const local = localCalendar(schedule.timezone ?? projectTimezone ?? 'UTC')?.(instant)
    if (!local) return { kind: 'unavailable' }
    const { date, time, weekdayName } = local
    if (
        !schedule.holidays.includes(date) &&
        schedule.days[weekdayName]?.some(([from, to]) => from <= time && time < to)
    ) {
        return { kind: 'inside' }
    }
    return { kind: 'outside', policy: schedule.outside }
}
