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
        let todayThrough = local.hour * 60 + local.minute
        if (oneFallBackAgo === nowReading) todayThrough = Math.min(1439, todayThrough + fellBack / minuteMs)
        const today = Date.parse(`${local.date}T00:00:00Z`)

        // The latest occurrence is on the latest local date that has one, so look back one date at a time.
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

        for (let day = 0; ; day += 1) {
            const date = new Date(today - day * dayMs)
            const calendar: CronDay = {
                day: date.getUTCDate(),
                month: date.getUTCMonth() + 1,
                weekday: date.getUTCDay()
            }
            const wallDate = date.toISOString().slice(0, 10)
            const started = occurrenceOn(calendar, wallDate, day === 0 ? todayThrough : 1439)
            if (Number.isNaN(started)) return { kind: 'unavailable' }
            if (started !== -Infinity) {
                // A start that already ended means every earlier one did too.
                if (started + duration > at) {
                    if (started + duration >= maxInstant) return { kind: 'unavailable' }
                    latestEnd = Math.max(latestEnd, started + duration)
                }
                break
            }
            // A date's last time begins up to a day behind UTC, after its midnight in UTC.
            if (today - day * dayMs + dayMs + zoneLeadMs + duration <= at) break
            if (today - day * dayMs < minInstant) return { kind: 'unavailable' }
        }
    }
    return latestEnd === -Infinity ? { kind: 'inactive' } : { kind: 'active', endsAt: new Date(latestEnd) }
}
