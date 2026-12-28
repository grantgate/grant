// SPDX-License-Identifier: Apache-2.0
// How the pages write times, ages and lengths of time, in the language of the page.

import { currentLocale, i18n } from '../i18n.ts'

const thai = 'th-TH-u-ca-gregory-hc-h23-nu-latn'
const dateTag = () => (currentLocale() === 'th' ? thai : 'en')
const relative = () =>
    new Intl.RelativeTimeFormat(currentLocale() === 'th' ? 'th' : 'en', { numeric: 'auto' })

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
            return unit === 'second' ? i18n.t('time.justNow') : relative().format(value, unit)
        }

        value = Math.round(value / size)
    }

    // The day in the reader's zone, as a release's page shows its times.
    return new Intl.DateTimeFormat(dateTag(), { dateStyle: 'medium', ...(timeZone && { timeZone }) }).format(
        new Date(at)
    )
}

/** A moment in the reader's own time zone, which it names. */
export function timeText(at: string, timeZone?: string) {
    if (currentLocale() === 'th') {
        const date = new Intl.DateTimeFormat(thai, {
            year: 'numeric',
            month: 'short',
            day: 'numeric',
            ...(timeZone && { timeZone })
        }).format(new Date(at))
        const zone = new Intl.DateTimeFormat(thai, {
            timeZoneName: 'short',
            ...(timeZone && { timeZone })
        })
            .formatToParts(new Date(at))
            .find((part) => part.type === 'timeZoneName')?.value

        return `${date} ${clockText(at, timeZone)}${zone ? ` ${zone}` : ''}`
    }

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
    const tag = currentLocale() === 'th' ? thai : 'en-GB'
    const written = (value: string | number, options: Intl.DateTimeFormatOptions) =>
        new Intl.DateTimeFormat(tag, { ...options, ...(timeZone && { timeZone }) }).format(new Date(value))
    const day = (value: string | number) => written(value, { dateStyle: 'short' })

    if (day(at) === day(now)) return i18n.t('time.today')
    // The day before on that zone's calendar, where a day is not always 24 hours: from now, back over what
    // has passed of today and half a day more lands near noon of yesterday.
    const passed = Number(written(now, { hour: 'numeric', hourCycle: 'h23' }))
    if (day(at) === day(now - (passed + 12) * 3_600_000)) return i18n.t('time.yesterday')

    const year =
        written(at, { year: 'numeric' }) === written(now, { year: 'numeric' }) ? undefined : 'numeric'

    return written(at, { weekday: 'short', day: 'numeric', month: 'short', year })
}

/** `Just now`, `10:24`, `Yesterday, 10:51` or `Tue 8 Dec, 22:00`, in the reader's zone. For the past. */
export function dayText(at: string, now = Date.now(), timeZone?: string) {
    if (Math.abs(now - Date.parse(at)) < 60_000) return i18n.t('time.justNowTitle')
    const clock = clockText(at, timeZone).slice(0, 5)
    const day = dayName(at, now, timeZone)

    return day === i18n.t('time.today') ? clock : `${day}, ${clock}`
}

/** `10:46:22`, with its day before it where that is not the day of `before`: a run may take days. */
export function momentText(at: string, before: string | number, now: number, timeZone?: string) {
    const day = dayName(at, now, timeZone)
    const clock = clockText(at, timeZone)

    return day === dayName(before, now, timeZone) ? clock : `${day}, ${clock}`
}

/** `10:46:22`, in the reader's zone. */
export function clockText(at: string, timeZone?: string) {
    return new Intl.DateTimeFormat(currentLocale() === 'th' ? thai : 'en-GB', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
        ...(timeZone && { timeZone })
    }).format(new Date(at))
}

/**
 * `4s`, `2m 48s` or `2h 00m`, and in Thai `4 วินาที`; `short` is for a table, where `2 นาที 48 วิ` fits.
 */
export function durationText(milliseconds: number, short = false) {
    const seconds = Math.max(0, Math.round(milliseconds / 1000))
    const two = (value: number) => String(value).padStart(2, '0')

    if (currentLocale() === 'th') {
        if (seconds < 60) return `${seconds} ${short ? 'วิ' : 'วินาที'}`
        if (seconds < 3600) {
            return `${Math.floor(seconds / 60)} นาที ${two(seconds % 60)} ${short ? 'วิ' : 'วินาที'}`
        }

        return `${Math.floor(seconds / 3600)} ${short ? 'ชม.' : 'ชั่วโมง'} ${two(Math.floor(seconds / 60) % 60)} นาที`
    }

    if (seconds < 60) return `${seconds}s`
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${two(seconds % 60)}s`

    return `${Math.floor(seconds / 3600)}h ${two(Math.floor(seconds / 60) % 60)}m`
}

/** Whether a value from outside is safe to link to. */
export const isWebUrl = (value: string) => /^https?:\/\//i.test(value)
