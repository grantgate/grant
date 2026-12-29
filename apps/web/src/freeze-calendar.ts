// SPDX-License-Identifier: Apache-2.0
// The next four weeks of an environment's freezes, for a calendar: when each window is in force, by the same
// rules a run is judged by (`config-model`), and the part of each day it covers on the project's clock.

import { freezeDateBounds, LIMITS, recurringFreezeSpans } from '@grantgate/config-model'
import { isItemList, member } from './draft-document.ts'
import { asWritten } from './environment-facts.ts'
import { localTime, zonedTime } from './freeze-facts.ts'

export const WEEKS = 4
const dayMs = 86_400_000

export interface Span {
    start: number
    end: number
    reason: string
    /** A weekly window that starts again before it ends, past the four weeks: `end` is not where it stops. */
    goesOn?: true
}

export interface CalendarDay {
    /** `2026-12-28` by the project's clock. */
    date: string
    /** The parts of the day that are frozen, as fractions of it. */
    frozen: Array<readonly [from: number, to: number]>
    today: boolean
}

export interface FreezeCalendar {
    days: CalendarDay[]
    /** When the four weeks begin and end. */
    from: number
    to: number
    /** Each time a window is in force in those days, in the order they start. */
    spans: Span[]
    /** The windows that cannot be read, by their reason or id. */
    unreadable: string[]
    /** The lists none of which is read: written as something else, or longer than admission takes. */
    lists: Array<'freeze' | 'freezeDates'>
}

const dayAfter = (date: string, days: number) =>
    new Date(Date.parse(`${date}T00:00:00Z`) + days * dayMs).toISOString().slice(0, 10)

/** Four whole weeks from the Monday of this one, or undefined where the zone cannot be read. */
export function freezeCalendar(policies: unknown, zone: string, now: Date): FreezeCalendar | undefined {
    const today = localTime(now.toISOString(), zone)?.slice(0, 10)
    if (!today) return undefined
    const monday = dayAfter(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7))
    const starts: number[] = []
    for (let day = 0; day <= WEEKS * 7; day += 1) {
        const written = zonedTime(`${dayAfter(monday, day)}T00:00`, zone)
        if (!written) return undefined
        starts.push(Date.parse(written))
    }
    const from = starts[0] as number
    const to = starts.at(-1) as number
    const spans: Span[] = []
    const unreadable: string[] = []
    const lists: FreezeCalendar['lists'] = []

    for (const list of ['freeze', 'freezeDates'] as const) {
        const written = member(policies, list)
        if (written === undefined) continue
        // Past the limit admission refuses every run; the limit also bounds the work done here.
        if (!isItemList(written) || written.length > LIMITS[list]) {
            lists.push(list)
            continue
        }
        for (const window of written) {
            const reason = asWritten(window.reason) || asWritten(window.id)
            if (list === 'freeze') {
                const found = recurringFreezeSpans(window as never, zone, from, to)
                if (found)
                    spans.push(
                        ...found.map((span) => {
                            // The walk stops at `to`: an end past it is the real one only where no later
                            // start reaches back into the window.
                            const further =
                                span.end > to
                                    ? recurringFreezeSpans(window as never, zone, from, span.end + 1)
                                    : undefined
                            const goesOn = further?.some(
                                ({ start, end }) => start === span.start && end > span.end
                            )

                            return { ...span, reason, ...(goesOn && { goesOn: true as const }) }
                        })
                    )
                else unreadable.push(reason)
                continue
            }
            const bounds = freezeDateBounds(window.start, window.end)
            if (!bounds) unreadable.push(reason)
            else if (bounds.endMs > from && bounds.startMs < to)
                spans.push({ start: bounds.startMs, end: bounds.endMs, reason })
        }
    }
    spans.sort((a, b) => a.start - b.start || a.end - b.end)

    const days = starts.slice(0, -1).map((start, at): CalendarDay => {
        const end = starts[at + 1] as number
        const parts = spans.flatMap((span) => {
            const [first, last] = [Math.max(span.start, start), Math.min(span.end, end)]

            return first < last
                ? [[(first - start) / (end - start), (last - start) / (end - start)] as const]
                : []
        })
        // Windows that overlap are one band.
        const frozen: Array<[number, number]> = []
        for (const [first, last] of parts.sort((a, b) => a[0] - b[0])) {
            const open = frozen.at(-1)
            if (open && first <= open[1]) open[1] = Math.max(open[1], last)
            else frozen.push([first, last])
        }
        const date = dayAfter(monday, at)

        return { date, frozen, today: date === today }
    })

    return { days, from, to, spans, unreadable, lists }
}
