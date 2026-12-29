// SPDX-License-Identifier: Apache-2.0
// Freezes in the words of the language shown.

import type { TFunction } from 'i18next'
import type { Weekly } from './freeze-facts.ts'

/** The name of a weekday in the language shown. */
export function weekdayName(day: number, locale: string) {
    // 1 January 2024 was a Monday.
    return new Intl.DateTimeFormat(locale === 'th' ? 'th-TH' : 'en-GB', {
        weekday: 'long',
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
