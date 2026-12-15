// SPDX-License-Identifier: Apache-2.0

import type { localCalendar } from './local-calendar.ts'

const minuteMs = 60_000
const dayMs = 24 * 60 * minuteMs

export interface WallTimeInstants {
    /** The first instant at which the zone's clock shows this wall time. */
    first: number
    /** The same instant, or a later one when the clock falls back and repeats this wall time. */
    last: number
}

type Projection = NonNullable<ReturnType<typeof localCalendar>>

/**
 * Where a zone's clock shows `date` (`YYYY-MM-DD`) at `minuteOfDay`, from the zone's projection. A wall
 * time the zone skips begins when the clock jumps past it (.plan/12 §15.1). A wall time the zone
 * repeats has two instants.
 */
export function wallTimesIn(
    project: Projection
): (date: string, minuteOfDay: number) => WallTimeInstants | undefined {
    /** The local clock of an instant, read as if it were UTC. */
    const wallOf = (instant: number) => {
        const local = project(instant)
        return local === undefined ? undefined : Date.parse(`${local.date}T${local.time}:00Z`)
    }
    return (date, minuteOfDay) => {
        if (
            !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
            !Number.isInteger(minuteOfDay) ||
            minuteOfDay < 0 ||
            minuteOfDay >= 1440
        ) {
            return undefined
        }
        const midnight = Date.parse(`${date}T00:00:00Z`)
        // `Date.parse` silently moves a day that does not exist, such as February 30, to the next month.
        if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date)
            return undefined
        const wall = midnight + minuteOfDay * minuteMs
        // The offset in effect changes at most once between a day before and a day after a wall time.
        // Near the ends of the calendar, read it from the farthest instants the zone can project.
        const farthest = (direction: -1 | 1) => {
            for (const distance of [dayMs, 60 * minuteMs, minuteMs, 0]) {
                const instant = wall + direction * distance
                const shown = wallOf(instant)
                if (shown !== undefined) return { instant, offset: shown - instant }
            }
            return undefined
        }
        const first = farthest(-1)
        const last = farthest(1)
        if (!first || !last) return undefined
        const before = first.instant
        const after = last.instant

        const shown = [wall - first.offset, wall - last.offset].filter((instant) => wallOf(instant) === wall)
        if (shown.length > 0) return { first: Math.min(...shown), last: Math.max(...shown) }

        // Skipped: find the minute the clock jumps over it, the first one on the later offset.
        let low = before
        let high = after
        while (high - low > minuteMs) {
            const middle = Math.floor((low + high) / (2 * minuteMs)) * minuteMs
            const shown = wallOf(middle)
            if (shown === undefined) return undefined
            if (shown - middle === first.offset) low = middle
            else high = middle
        }
        return high === after ? undefined : { first: high, last: high }
    }
}
