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

/** The day of a moment on the reader's calendar: `Today`, `Yesterday` or `Tue 8 Dec`. */
function dayName(at: string | number, now: number, timeZone?: string) {
    const written = (value: string | number, options: Intl.DateTimeFormatOptions) =>
        new Intl.DateTimeFormat('en-GB', { ...options, ...(timeZone && { timeZone }) }).format(
            new Date(value)
        )
    const day = (value: string | number) => written(value, { dateStyle: 'short' })

    if (day(at) === day(now)) return 'Today'
    // The day before on that zone's calendar, where a day is not always 24 hours: from now, back over what
    // has passed of today and half a day more lands near noon of yesterday.
    const passed = Number(written(now, { hour: 'numeric', hourCycle: 'h23' }))
    if (day(at) === day(now - (passed + 12) * 3_600_000)) return 'Yesterday'

    const year =
        written(at, { year: 'numeric' }) === written(now, { year: 'numeric' }) ? undefined : 'numeric'

    return written(at, { weekday: 'short', day: 'numeric', month: 'short', year })
}

/** `Just now`, `10:24`, `Yesterday, 10:51` or `Tue 8 Dec, 22:00`, in the reader's zone. For the past. */
export function dayText(at: string, now = Date.now(), timeZone?: string) {
    if (Math.abs(now - Date.parse(at)) < 60_000) return 'Just now'
    const clock = clockText(at, timeZone).slice(0, 5)
    const day = dayName(at, now, timeZone)

    return day === 'Today' ? clock : `${day}, ${clock}`
}

/** `10:46:22`, with its day before it where that is not the day of `before`: a run may take days. */
export function momentText(at: string, before: string | number, now: number, timeZone?: string) {
    const day = dayName(at, now, timeZone)
    const clock = clockText(at, timeZone)

    return day === dayName(before, now, timeZone) ? clock : `${day}, ${clock}`
}

/** `10:46:22`, in the reader's zone. */
export function clockText(at: string, timeZone?: string) {
    return new Intl.DateTimeFormat('en-GB', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
        ...(timeZone && { timeZone })
    }).format(new Date(at))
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
