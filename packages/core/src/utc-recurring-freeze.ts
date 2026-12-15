// SPDX-License-Identifier: Apache-2.0

import { compileCron, type Environment, LIMITS, parseDuration } from '@grantgate/config-model'

type Window = Pick<Environment['policies']['freeze'][number], 'cron' | 'duration' | 'timezone'>
export type UtcRecurringFreezeOutcome =
    | { kind: 'inactive' }
    | { kind: 'active'; endsAt: Date }
    | { kind: 'unavailable' }

const minuteMs = 60_000
const dayMs = 24 * 60 * minuteMs
const maxDurationMs = 14 * dayMs
const minInstant = Date.parse('0001-01-01T00:00:00Z')
const maxInstant = Date.parse('+010000-01-01T00:00:00Z')

function isUtc(zone: string | null) {
    if (!zone) return false
    if (zone === 'UTC') return true
    try {
        return new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone === 'UTC'
    } catch (error) {
        if (error instanceof RangeError) return false
        throw error
    }
}

/** Evaluate only UTC recurring freezes from validated config. Pass the resolved project/organization
 * timezone, or null if unknown. Unknown and non-UTC schedules are unavailable, never inactive.
 */
export function utcRecurringFreezeAt(
    windows: readonly Window[],
    now: Date,
    effectiveTimezone: string | null
): UtcRecurringFreezeOutcome {
    let at: number
    try {
        at = Date.prototype.getTime.call(now)
    } catch {
        return { kind: 'unavailable' }
    }
    if (!Number.isFinite(at) || at < minInstant || at >= maxInstant) return { kind: 'unavailable' }
    if (!Array.isArray(windows) || windows.length > LIMITS.freeze) return { kind: 'unavailable' }

    let latestEnd = -Infinity
    const today = Math.floor(at / dayMs) * dayMs
    for (const window of windows) {
        if (!window || !isUtc(window.timezone ?? effectiveTimezone)) return { kind: 'unavailable' }
        if (typeof window.cron !== 'string' || typeof window.duration !== 'string')
            return { kind: 'unavailable' }
        const duration = parseDuration(window.duration)
        const matches = compileCron(window.cron)
        if (!matches || duration === undefined || duration < minuteMs || duration > maxDurationMs)
            return { kind: 'unavailable' }

        let matched = false
        const cutoff = at - duration
        for (let day = today; day + dayMs - minuteMs > cutoff && day >= minInstant; day -= dayMs) {
            const date = new Date(day)
            const minute = matches.latestMinuteOfDay(
                { day: date.getUTCDate(), month: date.getUTCMonth() + 1, weekday: date.getUTCDay() },
                day === today ? Math.floor((at - today) / minuteMs) : 1439
            )
            if (minute === undefined) continue
            const start = day + minute * minuteMs
            if (start <= cutoff) break
            if (start + duration >= maxInstant) return { kind: 'unavailable' }
            latestEnd = Math.max(latestEnd, start + duration)
            matched = true
            break
        }
        if (!matched && cutoff < minInstant - minuteMs) return { kind: 'unavailable' }
    }
    return latestEnd === -Infinity ? { kind: 'inactive' } : { kind: 'active', endsAt: new Date(latestEnd) }
}
