// SPDX-License-Identifier: Apache-2.0
// When a weekly freeze is in force over a stretch of time, for a calendar to draw. It is a walk of its own
// over the parts a run is judged with (cron, zone calendar, wall times), by the same rules: each start the
// zone's clock shows, open for the duration after it.

import { localCalendar } from './local-calendar.ts'
import { wallTimesIn } from './local-wall-time.ts'
import { compileCron, parseDuration } from './primitives.ts'

/** In force from `start`, inclusive, to `end`, exclusive: milliseconds. */
export interface FreezeSpan {
    start: number
    end: number
}

const minuteMs = 60_000
const dayMs = 24 * 60 * minuteMs
const lastMinute = 1439
const maxDurationMs = 14 * dayMs
/** No zone's clock is further than a day from UTC, and a fall back adds less than another. */
const leadMs = 2 * dayMs

/**
 * The times between `from` and `to` in which the window is in force, in order and not overlapping; a start of
 * the window that reaches past either end is whole. Undefined where the schedule or the zone cannot be read, which is not the
 * same as never.
 */
export function recurringFreezeSpans(
    window: { cron: string; duration: string; timezone?: string | undefined },
    projectTimezone: string,
    from: number,
    to: number
): FreezeSpan[] | undefined {
    if (typeof window.cron !== 'string' || typeof window.duration !== 'string') return undefined
    const duration = parseDuration(window.duration)
    const matches = compileCron(window.cron)
    const project = localCalendar(window.timezone ?? projectTimezone)
    if (!matches || !project || duration === undefined) return undefined
    if (duration < minuteMs || duration > maxDurationMs || !Number.isFinite(from) || !Number.isFinite(to))
        return undefined

    const wallTimes = wallTimesIn(project)
    const starts: number[] = []
    for (let day = Math.floor((from - duration - leadMs) / dayMs) * dayMs; day < to + leadMs; day += dayMs) {
        const date = new Date(day)
        const calendar = {
            day: date.getUTCDate(),
            month: date.getUTCMonth() + 1,
            weekday: date.getUTCDay()
        }
        let minute = matches.latestMinuteOfDay(calendar, lastMinute)
        if (minute === undefined) continue

        const wallDate = date.toISOString().slice(0, 10)
        // On a day the clock does not change, each minute is that long after its first.
        const first = wallTimes(wallDate, 0)
        const last = wallTimes(wallDate, lastMinute)
        if (!first || !last) return undefined
        const steady =
            first.first === first.last &&
            last.first === last.last &&
            last.first - first.first === lastMinute * minuteMs

        for (; minute !== undefined; minute = matches.latestMinuteOfDay(calendar, minute - 1)) {
            if (steady) {
                starts.push(first.first + minute * minuteMs)
                continue
            }
            const instants = wallTimes(wallDate, minute)
            if (!instants) return undefined
            starts.push(instants.first)
            if (instants.last !== instants.first) starts.push(instants.last)
        }
    }

    const spans: FreezeSpan[] = []
    for (const start of starts.sort((a, b) => a - b)) {
        const end = start + duration
        if (end <= from || start >= to) continue
        const open = spans.at(-1)
        if (open && start <= open.end) open.end = Math.max(open.end, end)
        else spans.push({ start, end })
    }

    return spans
}
