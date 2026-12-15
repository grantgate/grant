// SPDX-License-Identifier: Apache-2.0

import type { CronMinute } from '@grantgate/config-model'

const weekdays = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const

interface LocalMinute extends CronMinute {
    weekdayName: (typeof weekdays)[number]
    date: string
    time: string
}

/** Project integer epoch milliseconds to Gregorian wall time. Reuse the formatter across projections. */
export function localCalendar(timeZone: string): ((instant: number) => LocalMinute | undefined) | undefined {
    if (!timeZone) return undefined
    let formatter: Intl.DateTimeFormat
    try {
        formatter = new Intl.DateTimeFormat('en-GB', {
            timeZone,
            calendar: 'gregory',
            numberingSystem: 'latn',
            weekday: 'short',
            year: 'numeric',
            era: 'short',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23'
        })
    } catch (error) {
        if (error instanceof RangeError) return undefined
        throw error
    }

    return (instant) => {
        // Intl treats undefined as the current wall clock; never let missing input do that.
        if (!Number.isInteger(instant) || Math.abs(instant) > 8.64e15) return undefined
        let parts: Intl.DateTimeFormatPart[]
        try {
            parts = formatter.formatToParts(instant)
        } catch (error) {
            if (error instanceof RangeError) return undefined
            throw error
        }
        const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value
        const weekdayName = weekdays.find((day) => day === part('weekday')?.toLowerCase())
        const year = part('year')
        if (part('era') !== 'AD' || !year || !/^\d{1,4}$/.test(year)) return undefined
        const month = part('month')
        const day = part('day')
        const hour = part('hour')
        const minute = part('minute')
        if (!weekdayName || !month || !day || !hour || !minute) return undefined
        return {
            weekdayName,
            weekday: weekdays.indexOf(weekdayName),
            month: Number(month),
            day: Number(day),
            hour: Number(hour),
            minute: Number(minute),
            date: `${year.padStart(4, '0')}-${month}-${day}`,
            time: `${hour}:${minute}`
        }
    }
}
