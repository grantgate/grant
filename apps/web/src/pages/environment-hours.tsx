// SPDX-License-Identifier: Apache-2.0
// Office hours of an environment (12 §15.2): the hours of each day in a time zone, the holidays, and what a
// run meets outside them.

import { BUSINESS_HOURS_END, BUSINESS_HOURS_START } from '@grantgate/config-model'
import { Button, PlusIcon, WarnIcon } from '@grantgate/ui'
import { useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { isObject, member } from '../draft-document.ts'
import { type Item, textOf } from '../environment-facts.ts'
import { weekdayName } from '../freeze-words.ts'
import { HelpButton } from '../help-button.tsx'
import { useLocale } from '../i18n.ts'
import type { Builder } from './configure.tsx'
import { policyAt, policyIssues, policyWriter, publishedEnvironment, unset } from './environment-policy.ts'
import { useFocusNext } from './order-buttons.tsx'
import { Problems } from './problems.tsx'
import { TimeZone } from './time-zone.tsx'
import { Ways } from './ways.tsx'

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const
type Day = (typeof DAYS)[number]
type Range = [string, string]
const OFFICE: Range = ['09:00', '18:00']
const MAX_RANGES = 10
const MAX_HOLIDAYS = 100

const isRange = (value: unknown): value is Range =>
    Array.isArray(value) && value.length === 2 && value.every((each) => typeof each === 'string')

/** The hours a day has, where it has some that can be shown. */
const openOn = (value: unknown) =>
    Array.isArray(value) && value.length > 0 && value.every(isRange) ? (value as Range[]) : undefined

/** What was there before it was switched off, kept while the sheet is open. */
interface Kept {
    hours?: unknown
    days: Partial<Record<Day, Range[]>>
}

/** Whether it can be shown field by field, and written again without losing any of it. */
function readableHours(value: unknown) {
    if (!isObject(value)) return false
    const days = value.days
    const holidays = value.holidays

    return (
        (value.timezone === undefined || typeof value.timezone === 'string') &&
        (holidays === undefined ||
            (Array.isArray(holidays) && holidays.every((each) => typeof each === 'string'))) &&
        isObject(days) &&
        Object.entries(days).every(
            ([day, ranges]) =>
                (DAYS as readonly string[]).includes(day) && Array.isArray(ranges) && ranges.every(isRange)
        )
    )
}

export function EnvironmentHours({ builder, environment }: { builder: Builder; environment: Item }) {
    const { t } = useTranslation('build')
    const write = policyWriter(builder, environment)
    const hours = policyAt(environment, 'businessHours')
    const on = hours !== undefined && hours !== null
    const published = publishedEnvironment(builder, environment)
    const kept = useRef<Kept>({ days: {} })
    const turn = (next: boolean) => {
        if (!next) {
            kept.current.hours = hours
            return write(['businessHours'], unset(published, ['businessHours'], null))
        }
        const was = published && policyAt(published, 'businessHours')
        const working = { days: Object.fromEntries(DAYS.slice(0, 5).map((day) => [day, [OFFICE]])) }

        return write(['businessHours'], kept.current.hours ?? (isObject(was) ? was : working))
    }

    return (
        <section data-help="environment.policies.businessHours">
            <div className="helphead">
                <h3 className="h">{t('environments.hours.title')}</h3>
                <HelpButton topic="environment.policies.businessHours" name={t('environments.hours.title')} />
            </div>
            <label className="check">
                <input type="checkbox" checked={on} onChange={(event) => turn(event.target.checked)} />
                {t('environments.hours.only')}
            </label>
            {on && !readableHours(hours) ? (
                <>
                    <p className="soft">{t('environments.policies.unreadablePart')}</p>
                    <Problems found={policyIssues(builder, environment, 'businessHours')} />
                </>
            ) : (
                on && (
                    <Hours
                        builder={builder}
                        environment={environment}
                        hours={hours as Item}
                        kept={kept.current.days}
                    />
                )
            )}
        </section>
    )
}

function Hours({
    builder,
    environment,
    hours,
    kept
}: {
    builder: Builder
    environment: Item
    hours: Item
    kept: Kept['days']
}) {
    const { t } = useTranslation('build')
    const write = policyWriter(builder, environment)
    const project = member(builder.document, 'project')
    const zone = textOf(member(project, 'timezone')) || 'UTC'
    const days = hours.days as Partial<Record<Day, Range[]>>
    const open = DAYS.some((day) => days[day]?.length)
    const found = (...path: string[]) => policyIssues(builder, environment, 'businessHours', ...path)
    const outside = hours.outside === undefined ? 'block' : hours.outside
    const published = publishedEnvironment(builder, environment)
    const was = published && policyAt(published, 'businessHours')
    const wasOutside = member(was, 'outside')

    return (
        <>
            <TimeZone
                label={t('environments.hours.zone')}
                help={t('environments.hours.zoneHelp', { zone })}
                value={hours.timezone as string | undefined}
                found={found('timezone')}
                onChange={(value) => write(['businessHours', 'timezone'], value, 'typing')}
            />
            <p className="help">{t('environments.hours.how')}</p>
            {DAYS.map((day, at) => (
                <DayHours
                    key={day}
                    at={at}
                    ranges={days[day]}
                    found={found('days', day)}
                    // A day ticked again gets back what it had, before anything usual.
                    back={() => kept[day] ?? openOn(member(member(was, 'days'), day)) ?? [OFFICE]}
                    // Days are written even when none is open: a schedule without them is refused.
                    onChange={(ranges, kind) => {
                        if (ranges === undefined && openOn(days[day])) kept[day] = days[day]
                        write(
                            ['businessHours', 'days'],
                            Object.fromEntries(
                                DAYS.flatMap((each) => {
                                    const value = each === day ? ranges : days[each]
                                    return value === undefined ? [] : [[each, value]]
                                })
                            ),
                            kind
                        )
                    }}
                />
            ))}
            {!open && (
                <p className="fault fault--care" role="status">
                    <WarnIcon />
                    <span>{t('environments.hours.never')}</span>
                </p>
            )}
            <Holidays
                dates={(hours.holidays as string[] | undefined) ?? []}
                found={found('holidays')}
                onChange={(dates) => {
                    // An empty list is left out, unless what is published writes one.
                    const listed = Array.isArray(member(was, 'holidays'))
                    write(['businessHours', 'holidays'], dates.length || listed ? dates : undefined, 'choice')
                }}
            />
            <Ways
                legend={t('environments.hours.outside')}
                name="outside"
                options={[
                    ['block', t('environments.hours.block'), t('environments.hours.blockWhat')],
                    ['require_approval', t('environments.hours.ask'), t('environments.hours.askWhat')]
                ]}
                chosen={outside}
                otherwise={outside === 'break_glass' ? t('environments.hours.breakGlass') : undefined}
                onChoose={(value) =>
                    write(
                        ['businessHours', 'outside'],
                        value === 'block' && wasOutside === undefined ? undefined : value
                    )
                }
                found={found('outside')}
            />
        </>
    )
}

/** One day: whether it has hours, and from when until when. */
function DayHours({
    at,
    ranges,
    found,
    back,
    onChange
}: {
    at: number
    ranges: Range[] | undefined
    found: ReturnType<typeof policyIssues>
    back: () => Range[]
    onChange: (ranges: Range[] | undefined, kind: 'typing' | 'choice') => void
}) {
    const { t } = useTranslation('build')
    const locale = useLocale()
    const name = weekdayName(at, locale)
    const box = useRef<HTMLFieldSetElement>(null)
    const focusNext = useFocusNext()
    // More hours start where the last end, while there is day left after them.
    const ends = ranges?.map((range) => range[1]) ?? []
    const latest = ends.every((end) => BUSINESS_HOURS_END.test(end)) ? [...ends].sort().at(-1) : undefined
    const after = latest !== undefined && latest < '24:00' ? latest : undefined
    const set = (index: number, end: 0 | 1, value: string) =>
        onChange(
            (ranges as Range[]).map((range, i) =>
                i === index ? (end ? [range[0], value] : [value, range[1]]) : range
            ),
            'typing'
        )

    return (
        <fieldset className="hours" ref={box}>
            <legend className="sr-only">{name}</legend>
            <label className="check">
                <input
                    type="checkbox"
                    checked={!!ranges?.length}
                    onChange={(event) => onChange(event.target.checked ? back() : undefined, 'choice')}
                />
                {name}
            </label>
            <div className="hours__ranges">
                {!ranges?.length && <p className="soft">{t('environments.hours.closed')}</p>}
                {ranges?.map((range, index) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: two ranges of a day may read the same
                    <div key={index} className="hours__range">
                        <input
                            className="input"
                            aria-label={t('environments.hours.from', { day: name })}
                            aria-invalid={!BUSINESS_HOURS_START.test(range[0]) || undefined}
                            inputMode="numeric"
                            value={range[0]}
                            onChange={(event) => set(index, 0, event.target.value)}
                        />
                        <span aria-hidden="true">–</span>
                        <input
                            className="input"
                            aria-label={t('environments.hours.until', { day: name })}
                            aria-invalid={
                                !BUSINESS_HOURS_END.test(range[1]) || range[0] >= range[1] || undefined
                            }
                            inputMode="numeric"
                            value={range[1]}
                            onChange={(event) => set(index, 1, event.target.value)}
                        />
                        {ranges.length > 1 && (
                            <Button
                                variant="quiet"
                                size="s"
                                aria-label={t('environments.hours.removeRange', {
                                    day: name,
                                    number: index + 1
                                })}
                                onClick={() => {
                                    focusNext(
                                        () =>
                                            box.current?.querySelector('[data-more]') ??
                                            box.current?.querySelector('input[inputmode]')
                                    )
                                    onChange(
                                        ranges.filter((_, i) => i !== index),
                                        'choice'
                                    )
                                }}
                            >
                                {t('environments.removeButton')}
                            </Button>
                        )}
                    </div>
                ))}
                {after !== undefined && ranges && ranges.length < MAX_RANGES && (
                    <Button
                        variant="quiet"
                        size="s"
                        data-more
                        aria-label={t('environments.hours.moreOn', { day: name })}
                        onClick={() => onChange([...ranges, [after, '24:00']], 'choice')}
                    >
                        {t('environments.hours.more')}
                    </Button>
                )}
                <Problems found={found} />
            </div>
        </fieldset>
    )
}

function Holidays({
    dates,
    found,
    onChange
}: {
    dates: readonly string[]
    found: ReturnType<typeof policyIssues>
    onChange: (dates: string[]) => void
}) {
    const { t } = useTranslation('build')
    const id = useId()
    const [date, setDate] = useState('')
    const box = useRef<HTMLDivElement>(null)
    const field = useRef<HTMLInputElement>(null)
    const focusNext = useFocusNext()
    const full = dates.length >= MAX_HOLIDAYS
    // The JSON may write a date twice, which publishing takes: each is listed once, and removed whole.
    const listed = [...new Set(dates)]
    const add = () => {
        if (!date || full) return
        if (!dates.includes(date)) onChange([...dates, date].sort())
        setDate('')
        field.current?.focus()
    }

    return (
        <div className="control" ref={box}>
            <label className="label" htmlFor={id}>
                {t('environments.hours.holidays')}
            </label>
            <p className="help">{t('environments.hours.holidaysHelp')}</p>
            {listed.length > 0 && (
                <ul className="named">
                    {listed.map((each, at) => (
                        <li key={each}>
                            <span>{each}</span>
                            <Button
                                variant="quiet"
                                size="s"
                                data-holiday
                                aria-label={t('environments.removeNamed', { name: each })}
                                onClick={() => {
                                    focusNext(() => {
                                        const left =
                                            box.current?.querySelectorAll<HTMLElement>('[data-holiday]')
                                        return left?.[at] ?? left?.[at - 1] ?? field.current
                                    })
                                    onChange(dates.filter((other) => other !== each))
                                }}
                            >
                                {t('environments.removeButton')}
                            </Button>
                        </li>
                    ))}
                </ul>
            )}
            <div className="hours__range">
                <input
                    ref={field}
                    id={id}
                    type="date"
                    className="input"
                    value={date}
                    onChange={(event) => setDate(event.target.value)}
                />
                <Button size="s" disabled={!date || full} onClick={add}>
                    <PlusIcon />
                    {t('environments.hours.addHoliday')}
                </Button>
            </div>
            <Problems found={found} />
        </div>
    )
}
