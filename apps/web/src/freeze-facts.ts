// SPDX-License-Identifier: Apache-2.0
// A weekly freeze as the builder says and writes it (03 §6.2): from one day and time to another, which the
// model holds as a cron and a duration.

import { compileCron, parseDuration } from '@grantgate/config-model'

const DAY_NAMES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']
const WEEK = 7 * 24 * 60

/** A minute of a week, by its day (0 is Sunday) and its time as `18:00`. */
export interface WeekTime {
    day: number
    time: string
}

export interface Weekly {
    from: WeekTime
    to: WeekTime
}

const pad = (value: number) => String(value).padStart(2, '0')
const clock = (minutes: number) => `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`
const minutesOf = (time: string) => {
    const found = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time)

    return found ? Number(found[1]) * 60 + Number(found[2]) : undefined
}

/**
 * The window as from a day and time of the week to another, or undefined where it is not one time on one day
 * of every week, or lasts a week or more: then only its cron says it.
 */
export function weeklyOf(cron: unknown, duration: unknown): Weekly | undefined {
    if (typeof cron !== 'string' || typeof duration !== 'string' || !compileCron(cron)) return undefined
    const [minute = '', hour = '', date, month, weekday = ''] = cron.trim().split(/\s+/)
    if (date !== '*' || month !== '*' || !/^\d+$/.test(minute) || !/^\d+$/.test(hour)) return undefined
    const named = DAY_NAMES.indexOf(weekday.toUpperCase())
    const day = named >= 0 ? named : /^\d$/.test(weekday) ? Number(weekday) % 7 : -1
    const ms = parseDuration(duration)
    if (day < 0 || ms === undefined || ms % 60_000 !== 0 || ms <= 0 || ms >= WEEK * 60_000) return undefined

    const start = Number(hour) * 60 + Number(minute)
    const end = (day * 24 * 60 + start + ms / 60_000) % WEEK

    return {
        from: { day, time: clock(start) },
        to: { day: Math.floor(end / (24 * 60)), time: clock(end % (24 * 60)) }
    }
}

/** How long from one time of the week to the next of another: `62h`, `62h30m`, `45m`. */
export function weeklyDuration({ from, to }: Weekly) {
    const [start, end] = [minutesOf(from.time), minutesOf(to.time)]
    if (start === undefined || end === undefined) return undefined
    const minutes = (to.day * 24 * 60 + end - (from.day * 24 * 60 + start) + WEEK) % WEEK
    if (!minutes) return undefined
    const [hours, rest] = [Math.floor(minutes / 60), minutes % 60]

    return `${hours ? `${hours}h` : ''}${rest ? `${rest}m` : ''}`
}

export function weeklyCron({ day, time }: WeekTime) {
    const minutes = minutesOf(time)

    return minutes === undefined
        ? undefined
        : `${minutes % 60} ${Math.floor(minutes / 60)} * * ${DAY_NAMES[day]}`
}
