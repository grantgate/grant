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

/** Whether a value from outside is safe to link to. */
export const isWebUrl = (value: string) => /^https?:\/\//i.test(value)
