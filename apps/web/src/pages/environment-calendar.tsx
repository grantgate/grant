// SPDX-License-Identifier: Apache-2.0
// The next four weeks of an environment's freezes: hatched in the grid, and each in words for a screen reader.

import { WarnIcon } from '@grantgate/ui'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { joinAnd } from '../builder-words.ts'
import { member } from '../draft-document.ts'
import { colorOf, environmentItems, type Item, knownColor, textOf } from '../environment-facts.ts'
import { freezeCalendar } from '../freeze-calendar.ts'
import { dateWords, momentWords, weekdayName } from '../freeze-words.ts'
import { useLocale } from '../i18n.ts'
import type { Builder } from './configure.tsx'

/** As many as are read out before the rest are counted. */
const READ = 40

export function EnvironmentCalendar({ builder, environment }: { builder: Builder; environment: Item }) {
    const { t } = useTranslation('build')
    const locale = useLocale()
    const zone = textOf(member(member(builder.document, 'project'), 'timezone')) || 'UTC'
    const policies = member(environment, 'policies')
    const has = ['freeze', 'freezeDates'].some((list) => {
        const written = member(policies, list)

        return written !== undefined && !(Array.isArray(written) && !written.length)
    })
    const calendar = useMemo(() => freezeCalendar(policies, zone, new Date()), [policies, zone])

    if (!has) return null
    if (!calendar) {
        return <p className="soft">{t('environments.calendar.noZone', { zone })}</p>
    }
    const { days, from, to, spans, lists } = calendar
    const unreadable = [
        ...lists.map((list) => t(`environments.freezes.${list}Title`)),
        ...calendar.unreadable.map((each) => each || t('environments.unnamed'))
    ]
    const written = new Intl.DateTimeFormat(locale === 'th' ? 'th-TH-u-ca-gregory' : 'en-GB', {
        day: 'numeric',
        month: 'short',
        timeZone: 'UTC'
    })

    return (
        <div className="stack">
            <h4 className="label">{t('environments.calendar.title')}</h4>
            {unreadable.length > 0 && (
                <p className="fault fault--care" role="status">
                    <WarnIcon />
                    <span>{t('environments.calendar.unreadable', { names: joinAnd(unreadable, t) })}</span>
                </p>
            )}
            <div
                className="month"
                aria-hidden="true"
                data-place={knownColor(colorOf(environment, environmentItems(builder.document)))}
            >
                {[0, 1, 2, 3, 4, 5, 6].map((day) => (
                    <span key={day} className="month__head">
                        {weekdayName(day, locale, 'short')}
                    </span>
                ))}
                {days.map(({ date, frozen, today }, at) => (
                    <span
                        key={date}
                        className={today ? 'month__cell month__cell--today' : 'month__cell'}
                        data-date={date}
                    >
                        {frozen.map(([from, to]) => (
                            <span
                                key={from}
                                className="month__frozen"
                                style={{ top: `${from * 100}%`, height: `${(to - from) * 100}%` }}
                            />
                        ))}
                        <span className="month__number">
                            {at === 0 || date.endsWith('-01')
                                ? written.format(Date.parse(date))
                                : Number(date.slice(-2))}
                        </span>
                    </span>
                ))}
            </div>
            <div className="sr-only">
                {spans.length === 0 ? (
                    <p>{t('environments.calendar.none')}</p>
                ) : (
                    <ul>
                        {spans.slice(0, READ).map((span, at) => {
                            const reason = span.reason || t('environments.unnamed')

                            return (
                                // biome-ignore lint/suspicious/noArrayIndexKey: two may read the same, and none holds state
                                <li key={at}>
                                    {span.start <= from && span.end >= to
                                        ? t('environments.calendar.whole', { reason })
                                        : span.goesOn
                                          ? t('environments.calendar.goesOn', {
                                                from: momentWords(
                                                    new Date(span.start).toISOString(),
                                                    zone,
                                                    locale
                                                ),
                                                reason
                                            })
                                          : t('environments.calendar.frozen', {
                                                when: dateWords(
                                                    {
                                                        start: new Date(span.start).toISOString(),
                                                        end: new Date(span.end).toISOString()
                                                    },
                                                    zone,
                                                    locale,
                                                    t
                                                ),
                                                reason
                                            })}
                                </li>
                            )
                        })}
                        {spans.length > READ && (
                            <li>{t('environments.calendar.more', { count: spans.length - READ })}</li>
                        )}
                    </ul>
                )}
            </div>
            <p className="help">{t('environments.calendar.note', { zone })}</p>
        </div>
    )
}
