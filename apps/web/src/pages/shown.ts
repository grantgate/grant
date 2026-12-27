// SPDX-License-Identifier: Apache-2.0
// How the release pages write times, and which values they link to.

const relative = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })

/** `5 minutes ago`, `yesterday`, or the day (in the reader's zone) once it is more than a month ago. */
export function ageText(at: string, now = Date.now(), timeZone?: string) {
    const seconds = Math.round((new Date(at).getTime() - now) / 1000)
    const steps: Array<[Intl.RelativeTimeFormatUnit, number]> = [
        ['second', 60],
        ['minute', 60],
        ['hour', 24],
        ['day', 30]
    ]
    let value = seconds

    for (const [unit, size] of steps) {
        if (Math.abs(value) < size) {
            return unit === 'second' ? 'just now' : relative.format(value, unit)
        }

        value = Math.round(value / size)
    }

    // The day in the reader's zone, as a release's page shows its times.
    return new Intl.DateTimeFormat('en', { dateStyle: 'medium', ...(timeZone && { timeZone }) }).format(
        new Date(at)
    )
}

/** A moment in the reader's own time zone, which it names. */
export function timeText(at: string, timeZone?: string) {
    return new Intl.DateTimeFormat('en', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
        timeZoneName: 'short',
        ...(timeZone && { timeZone })
    }).format(new Date(at))
}

/** `Just now`, `10:24`, `Yesterday, 10:51` or `Tue 8 Dec, 22:00`, in the reader's zone. */
export function dayText(at: string, now = Date.now(), timeZone?: string) {
    const when = new Date(at)
    if (Math.abs(now - when.getTime()) < 60_000) return 'Just now'

    const written = (value: Date | number, options: Intl.DateTimeFormatOptions) =>
        new Intl.DateTimeFormat('en-GB', { ...options, ...(timeZone && { timeZone }) }).format(value)
    const day = (value: Date | number) => written(value, { dateStyle: 'short' })
    const clock = written(when, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

    if (day(when) === day(now)) return clock
    // The day before on that zone's calendar, where a day is not always 24 hours: from now, back over what
    // has passed of today and half a day more lands near noon of yesterday.
    const passed = Number(written(now, { hour: 'numeric', hourCycle: 'h23' }))
    if (day(when) === day(now - (passed + 12) * 3_600_000)) return `Yesterday, ${clock}`

    const year =
        written(when, { year: 'numeric' }) === written(now, { year: 'numeric' }) ? undefined : 'numeric'
    const date = written(when, { weekday: 'short', day: 'numeric', month: 'short', year })

    return `${date}, ${clock}`
}

/** `4s`, `2m 48s` or `2h 00m`. */
export function durationText(milliseconds: number) {
    const seconds = Math.max(0, Math.round(milliseconds / 1000))
    const two = (value: number) => String(value).padStart(2, '0')

    if (seconds < 60) return `${seconds}s`
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${two(seconds % 60)}s`

    return `${Math.floor(seconds / 3600)}h ${two(Math.floor(seconds / 60) % 60)}m`
}

/** Whether a value from outside is safe to link to. */
export const isWebUrl = (value: string) => /^https?:\/\//i.test(value)
