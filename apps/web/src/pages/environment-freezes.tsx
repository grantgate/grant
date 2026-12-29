// SPDX-License-Identifier: Apache-2.0
// Freezes of an environment (12 §15.1): windows that come back every week, and ranges of dates. While one is
// in force no run starts and none is sent: nothing overrides a freeze yet.

import { LIMITS, parseDuration } from '@grantgate/config-model'
import { Button, PlusIcon } from '@grantgate/ui'
import { useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { freeId } from '../action-facts.ts'
import { isItemList, keyOf, member, type Step } from '../draft-document.ts'
import { issuesAt } from '../draft-issues.ts'
import { asWritten, type Item, textOf } from '../environment-facts.ts'
import {
    localTime,
    type Weekly,
    type WeekTime,
    weeklyCron,
    weeklyDuration,
    weeklyOf,
    zonedTime
} from '../freeze-facts.ts'
import { dateWords, inZone, weekdayName, weeklyWords } from '../freeze-words.ts'
import { HelpButton } from '../help-button.tsx'
import type { HelpTopic } from '../help-topics.ts'
import { useLocale } from '../i18n.ts'
import { span } from './action-guards.tsx'
import type { Builder } from './configure.tsx'
import { EnvironmentCalendar } from './environment-calendar.tsx'
import { policyAt, policyIssues, policyWriter, publishedEnvironment } from './environment-policy.ts'
import { Labelled } from './labelled.tsx'
import { useFocusNext } from './order-buttons.tsx'
import { Problems } from './problems.tsx'
import { TimeBox } from './time-box.tsx'
import { TimeZone } from './time-zone.tsx'

type Kind = 'freeze' | 'freezeDates'
const LIMIT = { freeze: LIMITS.freeze, freezeDates: LIMITS.freezeDates } as const

export function EnvironmentFreezes({ builder, environment }: { builder: Builder; environment: Item }) {
    const { t } = useTranslation('build')
    const behavior = policyAt(environment, 'freezeBehavior')

    return (
        <section data-help="environment.policies.freeze">
            <h3 className="h">{t('environments.freezes.title')}</h3>
            <p className="help">{t('environments.freezes.blocks')}</p>
            {behavior !== undefined && behavior !== 'block' && (
                <p className="help">
                    {t('environments.freezes.behavior', { value: JSON.stringify(behavior) })}
                </p>
            )}
            <Windows builder={builder} environment={environment} kind="freeze" />
            <Windows builder={builder} environment={environment} kind="freezeDates" />
            <EnvironmentCalendar builder={builder} environment={environment} />
        </section>
    )
}

/** One of the two lists: its windows said in words, each to be opened and changed, and one more to add. */
function Windows({ builder, environment, kind }: { builder: Builder; environment: Item; kind: Kind }) {
    const { t } = useTranslation('build')
    const locale = useLocale()
    const written = policyAt(environment, kind)
    const zone = textOf(member(member(builder.document, 'project'), 'timezone')) || 'UTC'
    // By its key, which two of one id do not share; the one just added by where it went, until it has one.
    const [open, setOpen] = useState<string | { added: number }>()
    const box = useRef<HTMLDivElement>(null)
    const focusNext = useFocusNext()

    if (written !== undefined && !isItemList(written)) {
        return (
            <>
                <p className="soft">{t('environments.policies.unreadablePart')}</p>
                <Problems found={policyIssues(builder, environment, kind)} />
            </>
        )
    }
    const windows = written ?? []
    const added = typeof open === 'object' ? keyOf(windows[open.added]) : undefined
    if (added) setOpen(added)
    const published = publishedEnvironment(builder, environment)
    const write = policyWriter(builder, environment)
    /** An empty list is left out, unless what is published writes one. */
    const writeList = (next: Item[]) => {
        const keep = published && Array.isArray(policyAt(published, kind))
        write([kind], next.length || keep ? next : undefined)
    }
    const add = () => {
        const taken = new Set(windows.map((each) => each.id))
        const id = freeId(kind === 'freeze' ? 'weekly' : 'dates', '', taken)
        const reason = t(`environments.freezes.${kind}Reason`)
        // By UTC where the project's zone cannot be read.
        const now = new Date().toISOString()
        const today = (localTime(now, zone) ?? now).slice(0, 10)
        const next = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)
        const after = new Date(Date.parse(`${next}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)
        const item =
            kind === 'freeze'
                ? { id, cron: '0 18 * * FRI', duration: '62h', reason }
                : {
                      id,
                      start: zonedTime(`${next}T00:00`, zone) ?? `${next}T00:00:00+00:00`,
                      end: zonedTime(`${after}T00:00`, zone) ?? `${after}T00:00:00+00:00`,
                      reason
                  }
        setOpen({ added: windows.length })
        writeList([...windows, item])
    }

    return (
        <div className="freezes" ref={box} data-help={`environment.policies.${kind}` satisfies HelpTopic}>
            <div className="helphead">
                <h4 className="label">{t(`environments.freezes.${kind}Title`)}</h4>
                {kind === 'freeze' ? (
                    <HelpButton
                        topic="environment.policies.freeze"
                        name={t('environments.freezes.freezeTitle')}
                    />
                ) : (
                    <HelpButton
                        topic="environment.policies.freezeDates"
                        name={t('environments.freezes.freezeDatesTitle')}
                    />
                )}
            </div>
            {windows.length > 0 && (
                <ul className="freezes__list">
                    {windows.map((item, at) => {
                        const key = keyOf(item) as string
                        const opened = typeof open === 'object' ? at === open.added : open === key
                        const name = asWritten(item.reason) || asWritten(item.id) || t('environments.unnamed')
                        const said =
                            kind === 'freeze'
                                ? windowWords(item, zone, t, locale)
                                : dateWords(item, zone, locale, t)

                        return (
                            <li key={keyOf(item)}>
                                <div className="freezes__row">
                                    <div>
                                        <p className="freezes__name">{name}</p>
                                        <p className="soft">{said}</p>
                                    </div>
                                    <span className="freezes__do">
                                        <Button
                                            variant="quiet"
                                            size="s"
                                            aria-expanded={opened}
                                            aria-label={t('environments.freezes.editNamed', { name })}
                                            onClick={() => setOpen(opened ? undefined : key)}
                                        >
                                            {t('environments.freezes.edit')}
                                        </Button>
                                        <Button
                                            variant="quiet"
                                            size="s"
                                            data-drop
                                            aria-label={t('environments.removeNamed', { name })}
                                            onClick={() => {
                                                focusNext(() => {
                                                    const left =
                                                        box.current?.querySelectorAll<HTMLElement>(
                                                            '[data-drop]'
                                                        )
                                                    return (
                                                        left?.[at] ??
                                                        left?.[at - 1] ??
                                                        box.current?.querySelector('[data-add]')
                                                    )
                                                })
                                                writeList(windows.filter((each) => each !== item))
                                            }}
                                        >
                                            {t('environments.removeButton')}
                                        </Button>
                                    </span>
                                </div>
                                <Problems
                                    found={issuesAt(builder.issues, [
                                        'environments',
                                        { key: keyOf(environment) as string },
                                        'policies',
                                        kind,
                                        { key: keyOf(item) as string }
                                    ])}
                                />
                                {opened && (
                                    <Fields
                                        builder={builder}
                                        environment={environment}
                                        kind={kind}
                                        item={item}
                                        zone={zone}
                                    />
                                )}
                            </li>
                        )
                    })}
                </ul>
            )}
            <Button size="s" data-add disabled={windows.length >= LIMIT[kind]} onClick={add}>
                <PlusIcon />
                {t(`environments.freezes.${kind}Add`)}
            </Button>
        </div>
    )
}

/** A weekly window as it is said: in words, or else as its cron. */
export function windowWords(
    item: Item,
    project: string,
    t: ReturnType<typeof useTranslation<'build'>>['t'],
    locale: string
) {
    const weekly = weeklyOf(item.cron, item.duration)
    const words = weekly
        ? weeklyWords(weekly, t, locale)
        : t('environments.freezes.cron', {
              cron: asWritten(item.cron) || '—',
              duration: asWritten(item.duration) || '—'
          })

    return inZone(words, textOf(item.timezone), project, t)
}

function Fields({
    builder,
    environment,
    kind,
    item,
    zone
}: {
    builder: Builder
    environment: Item
    kind: Kind
    item: Item
    zone: string
}) {
    const { t } = useTranslation('build')
    const at: Step[] = [
        'environments',
        { key: keyOf(environment) as string },
        'policies',
        kind,
        { key: keyOf(item) as string }
    ]
    const set = (field: string, value: unknown, how: 'typing' | 'choice' = 'choice') =>
        builder.edit([...at, field], value, how)
    const found = (field: string) => issuesAt(builder.issues, [...at, field])

    return (
        <div className="freezes__fields">
            <Labelled label={t('environments.freezes.reason')} found={found('reason')}>
                {(tied) => (
                    <input
                        {...tied}
                        className="input"
                        maxLength={200}
                        // biome-ignore lint/a11y/noAutofocus: opened by a press, to be written in
                        autoFocus
                        value={asWritten(item.reason)}
                        onChange={(event) => set('reason', event.target.value, 'typing')}
                    />
                )}
            </Labelled>
            {kind === 'freeze' ? (
                <WeeklyFields item={item} set={set} found={found} />
            ) : (
                <DateFields item={item} set={set} found={found} zone={zone} />
            )}
        </div>
    )
}

type Set = (field: string, value: unknown, how?: 'typing' | 'choice') => void
type Found = (field: string) => ReturnType<typeof issuesAt>

function WeeklyFields({ item, set, found }: { item: Item; set: Set; found: Found }) {
    const { t } = useTranslation('build')
    const weekly = weeklyOf(item.cron, item.duration)
    const ms = typeof item.duration === 'string' ? parseDuration(item.duration) : undefined
    const [refused, setRefused] = useState(false)
    // Decided when the window is opened: typing a cron that days could say does not take its box away.
    const [asCron, setAsCron] = useState(() => !weekly)
    // What days cannot say is cron from then on, also where someone else made it so.
    if (!weekly && !asCron) setAsCron(true)
    const toggle = weekly && (
        <Button
            variant="quiet"
            size="s"
            onClick={() => {
                setRefused(false)
                setAsCron(!asCron)
            }}
        >
            {t(asCron ? 'environments.freezes.byDays' : 'environments.freezes.byCron')}
        </Button>
    )
    const zoneField = (
        <TimeZone
            label={t('environments.freezes.zone')}
            help={t('environments.freezes.zoneHelp')}
            value={typeof item.timezone === 'string' ? item.timezone : undefined}
            found={found('timezone')}
            onChange={(value) => set('timezone', value, 'typing')}
        />
    )

    const change = (held: Weekly, end: 'from' | 'to', value: WeekTime) => {
        const next: Weekly = { ...held, [end]: value }
        const [cron, duration] = [weeklyCron(next.from), weeklyDuration(next)]
        setRefused(!duration)
        if (!cron || !duration) return
        // The start is written only where it moved: a cron written another way stays as it is.
        if (end === 'from') set('cron', cron)
        set('duration', duration)
    }

    // The button and the zone stand in one place for both ways, so that neither is drawn anew by a press.
    return (
        <>
            {!weekly || asCron ? (
                <>
                    {!weekly && <p className="help">{t('environments.freezes.asCron')}</p>}
                    {(['cron', 'duration'] as const).map((field) => (
                        <Labelled
                            key={field}
                            label={t(`environments.freezes.${field}Label`)}
                            found={found(field)}
                        >
                            {(tied) => (
                                <input
                                    {...tied}
                                    className="input input--code"
                                    spellCheck={false}
                                    value={asWritten(item[field])}
                                    onChange={(event) => set(field, event.target.value, 'typing')}
                                />
                            )}
                        </Labelled>
                    ))}
                </>
            ) : (
                <>
                    {(['from', 'to'] as const).map((end) => (
                        <WeekTimeFields
                            key={end}
                            legend={t(`environments.freezes.${end}`)}
                            value={weekly[end]}
                            onChange={(value) => change(weekly, end, value)}
                        />
                    ))}
                    {refused && (
                        <p className="fault" role="alert">
                            {t('environments.freezes.same')}
                        </p>
                    )}
                    {ms !== undefined && (
                        <p className="help">{t('environments.freezes.lasts', { span: span(ms, t) })}</p>
                    )}
                    <Problems found={[...found('cron'), ...found('duration')]} />
                </>
            )}
            {toggle}
            {zoneField}
        </>
    )
}

function WeekTimeFields({
    legend,
    value,
    onChange
}: {
    legend: string
    value: WeekTime
    onChange: (value: WeekTime) => void
}) {
    const { t } = useTranslation('build')
    const locale = useLocale()
    const id = useId()

    return (
        <fieldset className="freezes__time">
            <legend className="label">{legend}</legend>
            <select
                id={id}
                className="input"
                aria-label={t('environments.freezes.dayOf', { end: legend })}
                value={value.day}
                onChange={(event) => onChange({ ...value, day: Number(event.target.value) })}
            >
                {[1, 2, 3, 4, 5, 6, 0].map((day) => (
                    <option key={day} value={day}>
                        {weekdayName((day + 6) % 7, locale)}
                    </option>
                ))}
            </select>
            <TimeBox
                type="time"
                aria-label={t('environments.freezes.timeOf', { end: legend })}
                value={value.time}
                onWrite={(time) => onChange({ ...value, time })}
            />
        </fieldset>
    )
}

function DateFields({ item, set, found, zone }: { item: Item; set: Set; found: Found; zone: string }) {
    const { t } = useTranslation('build')

    return (
        <>
            {(['start', 'end'] as const).map((field) => {
                const shown = localTime(item[field], zone)

                return (
                    <Labelled key={field} label={t(`environments.freezes.${field}`)} found={found(field)}>
                        {(tied) =>
                            // What cannot be read as one instant stays as it is written.
                            shown === undefined && item[field] !== undefined ? (
                                <input {...tied} className="input" readOnly value={asWritten(item[field])} />
                            ) : (
                                <TimeBox
                                    {...tied}
                                    type="datetime-local"
                                    value={shown ?? ''}
                                    onWrite={(local) => {
                                        const written = zonedTime(local, zone)
                                        if (written) set(field, written)
                                    }}
                                />
                            )
                        }
                    </Labelled>
                )
            })}
            <p className="help">{t('environments.freezes.datesIn', { zone })}</p>
        </>
    )
}
