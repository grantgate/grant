// SPDX-License-Identifier: Apache-2.0

import {
    type CronMinute,
    compileCron,
    type Environment,
    LIMITS,
    parseDuration
} from '@grantgate/config-model'
import { localCalendar } from './local-calendar.ts'
import { wallTimesIn } from './local-wall-time.ts'

type CronDay = Pick<CronMinute, 'month' | 'day' | 'weekday'>
type Window = Pick<Environment['policies']['freeze'][number], 'cron' | 'duration' | 'timezone'>
export type RecurringFreezeOutcome =
    | { kind: 'inactive' }
    | { kind: 'active'; endsAt: Date }
    | { kind: 'unavailable' }

const minuteMs = 60_000
const dayMs = 24 * 60 * minuteMs
/** Longer than any fall back of a zone's clock, so the last one is within it. */
const foldWindowMs = 26 * 60 * minuteMs
/** No zone's clock is further than a day from UTC: a wall date begins up to that far into the next UTC day. */
const zoneLeadMs = dayMs
const maxDurationMs = 14 * dayMs
const minInstant = Date.parse('0001-01-01T00:00:00Z')
const maxInstant = Date.parse('+010000-01-01T00:00:00Z')

/**
 * Evaluate recurring freezes from validated config (.plan/12 §15.1): the latest cron start at or before
 * `now` in the window's zone, or else the project's, active until a duration after it. A wall time the
 * zone skips begins when the clock jumps past it. One it repeats occurs at each of its instants. Pass
 * the resolved project or organization zone, or null when unknown: an unknown zone and a schedule that
 * cannot be evaluated are `unavailable`, never `inactive`.
 */
export function recurringFreezeAt(
    windows: readonly Window[],
    now: Date,
    effectiveTimezone: string | null
): RecurringFreezeOutcome {
    let at: number
    try {
        at = Date.prototype.getTime.call(now)
    } catch {
        return { kind: 'unavailable' }
    }
    if (!Number.isFinite(at) || at < minInstant || at >= maxInstant) return { kind: 'unavailable' }
    if (!Array.isArray(windows) || windows.length > LIMITS.freeze) return { kind: 'unavailable' }

    // Windows usually share the project's zone: project each zone once.
    const zones = new Map<string, ReturnType<typeof localCalendar>>()

    let latestEnd = -Infinity
    for (const window of windows) {
        const zone = window?.timezone ?? effectiveTimezone
        if (!window || typeof zone !== 'string') return { kind: 'unavailable' }
        if (typeof window.cron !== 'string' || typeof window.duration !== 'string')
            return { kind: 'unavailable' }
        const duration = parseDuration(window.duration)
        const matches = compileCron(window.cron)
        if (!zones.has(zone)) zones.set(zone, localCalendar(zone))
        const project = zones.get(zone)
        const wallTimes = project && wallTimesIn(project)
        const local = project?.(at)
        if (
            !matches ||
            !wallTimes ||
            !project ||
            !local ||
            duration === undefined ||
            duration < minuteMs ||
            duration > maxDurationMs
        ) {
            return { kind: 'unavailable' }
        }

        // While the clock repeats the wall times it has shown since it fell back, those ahead of its
        // current reading have begun too. A fall back ends within a day; a reading a fall back old is
        // the same as now only while it is still being repeated.
        const minuteOf = Math.floor(at / minuteMs) * minuteMs
        /** The clock's reading at a minute, as if it were UTC (`2026-11-01T01:48` → epoch ms). */
        const readingOf = (instant: number) => {
            const shown = project(instant)
            return shown && Date.parse(`${shown.date}T${shown.time}:00Z`)
        }
        const nowReading = Date.parse(`${local.date}T${local.time}:00Z`)
        const aDayAgo = readingOf(minuteOf - foldWindowMs)
        const fellBack =
            aDayAgo === undefined ? 0 : aDayAgo - (minuteOf - foldWindowMs) - (nowReading - minuteOf)
        const oneFallBackAgo = fellBack >= minuteMs ? readingOf(minuteOf - fellBack) : undefined
        // A backward transition can revisit the previous date. The upper wall-clock bound must
        // include starts already seen on the first pass, even when they are on a later date.
        const repeating = oneFallBackAgo === nowReading
        const throughReading = repeating ? nowReading + fellBack : nowReading
        const throughDay = Math.floor(throughReading / dayMs) * dayMs

        /** The latest start at or before now among the day's cron times up to `through`, in ms. */
        const occurrenceOn = (calendar: CronDay, wallDate: string, through: number): number => {
            let latest = -Infinity
            for (let minute = matches.latestMinuteOfDay(calendar, through); ; ) {
                if (minute === undefined) return latest
                const instants = wallTimes(wallDate, minute)
                if (!instants) return Number.NaN
                if (instants.first <= at) {
                    // A start the clock has read a second time is later than any start of an earlier
                    // time of the day.
                    if (instants.last <= at) return Math.max(latest, instants.last)
                    // Read once so far: an earlier time may have begun later, before the clock fell back.
                    latest = Math.max(latest, instants.first)
                }
                // A time ahead of the clock that was not shown before it fell back has not begun.
                through = minute - 1
                minute = matches.latestMinuteOfDay(calendar, through)
            }
        }

        let latestStart = -Infinity
        for (let day = throughDay; ; day -= dayMs) {
            // No start on this or an earlier date can be later than this conservative UTC bound.
            const upperBound = day + dayMs + zoneLeadMs
            if (upperBound <= Math.max(at - duration, latestStart)) break
            if (day < minInstant) return { kind: 'unavailable' }
            const date = new Date(day)
            const calendar: CronDay = {
                day: date.getUTCDate(),
                month: date.getUTCMonth() + 1,
                weekday: date.getUTCDay()
            }
            const wallDate = date.toISOString().slice(0, 10)
            const through = day === throughDay ? Math.floor((throughReading - day) / minuteMs) : 1439
            const started = occurrenceOn(calendar, wallDate, through)
            if (Number.isNaN(started)) return { kind: 'unavailable' }
            latestStart = Math.max(latestStart, started)
            // Outside a fold, the last occurrence of a later local date is not earlier than
            // the last occurrence of a preceding date. Do not resolve unnecessary older dates.
            if (!repeating && latestStart !== -Infinity) break
        }
        if (latestStart + duration > at) {
            if (latestStart + duration >= maxInstant) return { kind: 'unavailable' }
            latestEnd = Math.max(latestEnd, latestStart + duration)
        }
    }
    return latestEnd === -Infinity ? { kind: 'inactive' } : { kind: 'active', endsAt: new Date(latestEnd) }
}
