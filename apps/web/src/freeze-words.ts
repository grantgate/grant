// SPDX-License-Identifier: Apache-2.0
// Freezes in the words of the language shown.

import { localCalendar, rfc3339 } from '@grantgate/config-model'
import type { TFunction } from 'i18next'
import { asWritten } from './environment-facts.ts'
import type { Weekly } from './freeze-facts.ts'

/** The name of a weekday in the language shown. */
export function weekdayName(day: number, locale: string, length: 'long' | 'short' = 'long') {
    // 1 January 2024 was a Monday.
    return new Intl.DateTimeFormat(locale === 'th' ? 'th-TH' : 'en-GB', {
        weekday: length,
        timeZone: 'UTC'
    }).format(Date.UTC(2024, 0, 1 + day))
}

/** Sunday is 0 in a cron; the week is shown from Monday. */
const named = (day: number, locale: string) => weekdayName((day + 6) % 7, locale)

export function weeklyWords({ from, to }: Weekly, t: TFunction<'build'>, locale: string) {
    const values = {
        fromDay: named(from.day, locale),
        from: from.time,
        toDay: named(to.day, locale),
        to: to.time
    }

    return from.day === to.day && from.time < to.time
        ? t('environments.freezes.sameDay', values)
        : t('environments.freezes.weekly', values)
}

/** The words for a window, naming its zone where that is not the project's. */
export const inZone = (words: string, zone: string, project: string, t: TFunction<'build'>) =>
    zone && zone !== project ? t('environments.freezes.inZone', { when: words, zone }) : words

/** A time by the clock of the zone, or as it is written where that cannot be read. */
export function momentWords(value: unknown, zone: string, locale: string) {
    // Only a time with its offset is one instant: any other would be read by this browser's clock.
    const at = rfc3339.safeParse(value).success ? Date.parse(value as string) : Number.NaN
    if (!Number.isFinite(at) || !localCalendar(zone)) return asWritten(value) || '—'

    return new Intl.DateTimeFormat(locale === 'th' ? 'th-TH-u-ca-gregory' : 'en-GB', {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
        timeZone: zone
    }).format(at)
}

/** A range of dates by the clock of the zone. */
export function dateWords(
    item: { start?: unknown; end?: unknown },
    zone: string,
    locale: string,
    t: TFunction<'build'>
) {
    return t('environments.freezes.dates', {
        from: momentWords(item.start, zone, locale),
        to: momentWords(item.end, zone, locale)
    })
}
