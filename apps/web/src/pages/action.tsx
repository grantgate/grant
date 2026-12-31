// SPDX-License-Identifier: Apache-2.0
// One action (04 §10): what it does as a sentence, and its sections, each with what it holds in a line. A
// part of the sentence, and the menu beside the sections, open the section it comes from.

import { LOCK_SCOPES, RESULT_MODES } from '@grantgate/config-model'
import { ErrorIcon, WarnIcon } from '@grantgate/ui'
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router'
import { Fragment, type ReactNode, useEffect, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { actionsOf, capital } from '../action-facts.ts'
import {
    asWritten,
    readActionSearch,
    SECTIONS,
    type SectionLine,
    sectionLines,
    sectionOf
} from '../action-sections.ts'
import { type SectionName, type SentenceFacts, sentenceHasChanged, sentenceOf } from '../action-sentence.ts'
import { alsoText, asksWords, askWords, joinAnd, joinList } from '../builder-words.ts'
import { isItemList, keyOf, member, type Step } from '../draft-document.ts'
import { issuesAt, type Located } from '../draft-issues.ts'
import type { DraftWord } from '../draft-saver.ts'
import { HelpButton } from '../help-button.tsx'
import type { HelpTopic } from '../help-topics.ts'
import { PlaceFlag } from '../place-flag.tsx'
import { Finding } from '../said.tsx'
import { ErrorNote } from '../ui.tsx'
import { Availability, saidByAvailability } from './action-availability.tsx'
import { Basics, type SectionForm, saidByBasics } from './action-basics.tsx'
import { ExecutorSection, saidByExecutor } from './action-executor.tsx'
import { GuardsSection, saidByGuards } from './action-guards.tsx'
import { Inputs, saidByInputs } from './action-inputs.tsx'
import { LockSection, saidByLock } from './action-lock.tsx'
import { MappingSection, saidByMapping } from './action-mapping.tsx'
import { NotifySection, saidByNotify } from './action-notify.tsx'
import { ResultSection, saidByResult } from './action-result.tsx'
import { Unreadable, useExecutors } from './actions.tsx'
import { useBuilder } from './configure.tsx'
import { useFollowed } from './follow.ts'
import { ActionRules } from './lazy-page.tsx'
import { Problems } from './problems.tsx'

const ROUTE = '/projects/$project/configure/actions/$action'
interface Fields {
    Form: (props: SectionForm) => ReactNode
    /** Whether one of its fields says a problem itself, by where it stands in the action. */
    says?: (path: readonly Step[], code: string, action: Record<string, unknown>) => boolean
    /** It shows those on a narrow screen too, where the others' forms are left out. */
    narrow?: boolean
}

/** What each section is set with. */
const FORMS: Record<SectionName, Fields> = {
    basics: { Form: Basics, says: saidByBasics },
    availability: { Form: Availability, says: saidByAvailability },
    inputs: { Form: Inputs, says: saidByInputs, narrow: true },
    executor: { Form: ExecutorSection, says: saidByExecutor },
    mapping: { Form: MappingSection, says: saidByMapping },
    guards: { Form: GuardsSection, says: saidByGuards },
    lock: { Form: LockSection, says: saidByLock },
    rules: { Form: ActionRules },
    result: { Form: ResultSection, says: saidByResult },
    notify: { Form: NotifySection, says: saidByNotify }
}

export function ProjectAction() {
    const { t } = useTranslation('build')
    const { project, document: draft, canEdit } = useBuilder()
    const { action: id } = useParams({ from: ROUTE })
    const { at } = useSearch({ from: ROUTE })
    const navigate = useNavigate({ from: ROUTE })
    const written = member(draft, 'actions')
    const {
        item: action,
        alike,
        first
    } = useFollowed(actionsOf(draft), id, at, (now, key) => {
        void navigate({
            params: { project, action: now },
            search: (before) => ({ ...readActionSearch(before), at: key }),
            replace: true,
            resetScroll: false
        })
    })

    // As the list page has it: nothing is said of one action among what cannot be read as actions.
    if (written !== undefined && !isItemList(written)) {
        return (
            <div className="space-y-4">
                <h1 className="title">{t('action.title')}</h1>
                <Unreadable />
            </div>
        )
    }

    if (!action) {
        return (
            <div className="space-y-4">
                <h1 className="title">{t('action.noSuch')}</h1>
                <p>{t(canEdit ? 'action.notInDraft' : 'action.notInConfig')}</p>
                <Link to="/projects/$project/configure/actions" params={{ project }} className="underline">
                    {t('action.back')}
                </Link>
            </div>
        )
    }

    // Its own for each action: nothing of one that was shown, such as what was open, goes on to the next.
    return <Page key={keyOf(action)} action={action} alike={alike} first={first} />
}

/** One action's page. `alike`: how many have its id; `first`: shown as the first of them, none named. */
function Page({ action, alike, first }: { action: Record<string, unknown>; alike: number; first: boolean }) {
    const { t } = useTranslation('build')
    const builder = useBuilder()
    const { document: draft, published, canEdit, issues, edit } = builder
    const search = useSearch({ from: ROUTE })
    const navigate = useNavigate({ from: ROUTE })
    const { kinds, executors } = useExecutors(builder)
    const [open, setOpen] = useState<ReadonlySet<SectionName>>(
        () => new Set(search.section ? [search.section] : (Object.keys(FORMS) as SectionName[]))
    )
    const [refused, setRefused] = useState<DraftWord>()
    // The section to bring into view once it is drawn open.
    const going = useRef<SectionName | null>(search.section ?? null)
    // The section the address asked for last, to follow it as the history is moved through.
    const asked = useRef(search.section)

    useEffect(() => {
        const name = search.section
        if (name === asked.current) return
        asked.current = name
        if (!name) return
        going.current = name
        setOpen((was) => (was.has(name) ? was : new Set(was).add(name)))
    })
    useEffect(() => {
        if (going.current && bring(going.current)) going.current = null
    })

    const set = (name: SectionName, to: boolean) =>
        setOpen((was) => {
            if (was.has(name) === to) return was
            const next = new Set(was)
            if (to) next.add(name)
            else next.delete(name)
            return next
        })
    const show = (name: SectionName) => {
        // One that is open is gone to at once, as nothing is drawn anew for it.
        if (open.has(name)) bring(name)
        else going.current = name
        set(name, true)
        void navigate({
            search: (before) => ({ ...readActionSearch(before), section: name }),
            replace: true,
            // The section is where the page is to be, not its top.
            resetScroll: false
        })
    }

    const key = keyOf(action) as string
    const found = issuesAt(issues, ['actions', { key }])
    const form: Omit<SectionForm, 'action'> = {
        document: draft,
        published,
        canEdit,
        found: (path) => issuesAt(issues, ['actions', { key }, ...path]),
        put: (path, value, kind = 'typing') => setRefused(edit(['actions', { key }, ...path], value, kind))
    }
    const lines = sectionLines(action, draft, executors)
    const sentence = sentenceOf(action, draft, published, executors)

    return (
        <div className="space-y-4" data-help="actions">
            <div className="toolbar">
                <h1 className="title">{String(action.label || action.id || t('actions.unnamed'))}</h1>
            </div>
            <ErrorNote error={kinds.error}>
                <button type="button" className="underline" onClick={() => void kinds.refetch()}>
                    {t('actions.tryAgain')}
                </button>
            </ErrorNote>
            {refused && (
                <p role="alert" className="fault">
                    <ErrorIcon />
                    <span>{t(refused)}</span>
                </p>
            )}
            {canEdit && <p className="soft phone-only">{t('action.wide')}</p>}
            {alike > 1 && (
                <p role="status" className="soft">
                    <Trans i18nKey="action.alike" ns="build" values={{ count: alike }} />{' '}
                    {t(first ? 'action.alikeFirst' : 'action.alikeCheck')}
                </p>
            )}
            <Sentence sentence={sentence} at={search.at} onShow={show} />
            <ToFix found={found} onShow={show} />
            {sentenceHasChanged(sentence) && <p className="soft">{t('action.dashed')}</p>}
            <div className="builder">
                <nav className="builder__menu" aria-label={t('action.sections')}>
                    {SECTIONS.map(({ name, titleKey }) => (
                        <button
                            key={name}
                            type="button"
                            aria-current={search.section === name ? 'true' : undefined}
                            onClick={() => show(name)}
                        >
                            {t(titleKey)}
                            <Count found={found.filter((issue) => sectionOf(issue) === name)} />
                        </button>
                    ))}
                </nav>
                <div>
                    {SECTIONS.map(({ name, titleKey }) => {
                        const { Form, says, narrow } = FORMS[name]
                        const own = found.filter((issue) => sectionOf(issue) === name)
                        const said = own.filter((issue) => says?.(issue.at.slice(2), issue.code, action))
                        const listed = own.filter((issue) => !said.includes(issue))

                        return (
                            <details
                                key={name}
                                id={`section-${name}`}
                                className="fold"
                                data-help={HELP[name]}
                                open={open.has(name)}
                                onToggle={(event) => set(name, event.currentTarget.open)}
                            >
                                <summary className="fold__head">
                                    <h2 className="h">{t(titleKey)}</h2>
                                    <span className="fold__line">
                                        <Line line={lines[name]} />
                                    </span>
                                </summary>
                                <div className="fold__body">
                                    {/* In the body: a press in the head would fold the section. */}
                                    {HELP[name] && (
                                        <div className="fold__help">
                                            <HelpButton topic={HELP[name]} name={t(titleKey)} />
                                        </div>
                                    )}
                                    {/* An empty list would still take its gap among the fields. */}
                                    {listed.length > 0 && <Problems found={listed} />}
                                    {/* The form is left out on a narrow screen, and its fields' words with it. */}
                                    {said.length > 0 && !narrow && (
                                        <div className="phone-only">
                                            <Problems found={said} />
                                        </div>
                                    )}
                                    <Form action={action} {...form} />
                                </div>
                            </details>
                        )
                    })}
                </div>
            </div>
        </div>
    )
}

/** The text of each section that has one. */
const HELP: Partial<Record<SectionName, HelpTopic>> = {
    basics: 'action.basics',
    availability: 'action.availability',
    inputs: 'action.inputs',
    executor: 'action.executor',
    mapping: 'action.mapping',
    rules: 'rules',
    guards: 'action.guards',
    lock: 'action.lock',
    result: 'action.result',
    notify: 'action.notify'
}

/** Scrolls a section to the top and takes the keyboard to its head, where it is in the page. */
function bring(name: SectionName) {
    const node = window.document.getElementById(`section-${name}`)
    node?.scrollIntoView({ block: 'start' })
    node?.querySelector('summary')?.focus({ preventScroll: true })
    return node !== null
}

/** That list, when each of its parts is a node of the page. */
function Joined({
    items,
    other,
    last
}: {
    items: ReadonlyArray<{ key: string; node: ReactNode }>
    other: string
    last: string
}) {
    return (
        <>
            {items.map((item, at) => (
                <Fragment key={item.key}>
                    {at > 0 && (at === items.length - 1 ? last : other)}
                    {item.node}
                </Fragment>
            ))}
        </>
    )
}

const vowel = (word: string) => (/^[aeiou]/i.test(word) ? 'an' : 'a')

/** The action said in one sentence; each part that is its own leads to where it is set. */
function Sentence({
    sentence,
    at,
    onShow
}: {
    sentence: SentenceFacts
    /** The key of the item pressed, which the address of a part keeps. */
    at: string | undefined
    onShow: (name: SectionName) => void
}) {
    const { t } = useTranslation('build')
    const part = (
        section: SectionName,
        changed: boolean,
        content: ReactNode,
        place?: SentenceFacts['places'][number]
    ) => (
        <PartLink section={section} changed={changed} at={at} onShow={onShow} place={place}>
            {content}
        </PartLink>
    )
    const other = t('actions.asksJoinOther')
    const last = t('actions.listOr')

    const named =
        sentence.who.named === 1
            ? t('action.sentence.whoNamedOne')
            : t('action.sentence.whoNamedMany', { count: sentence.who.named })
    const people = [...sentence.who.roles, ...(sentence.who.named ? [named] : [])]
    const whoText = people.length ? joinList(people, t) : t('action.sentence.whoSomeone')
    const article = sentence.who.roles.length ? (
        <>
            {t(
                vowel(sentence.who.roles[0] as string) === 'an'
                    ? 'action.sentence.articleAn'
                    : 'action.sentence.articleA'
            )}
        </>
    ) : (
        ''
    )
    const who = part('guards', sentence.who.changed, whoText)
    const nobody = part('guards', sentence.who.changed, t('action.sentence.nobody'))

    const release = sentence.release.kinds.length ? (
        <Trans
            i18nKey="action.sentence.release"
            ns="build"
            values={{
                article: t(
                    vowel(sentence.release.kinds[0] as string) === 'an'
                        ? 'action.sentence.articleAn'
                        : 'action.sentence.articleA'
                ),
                kinds: part('availability', sentence.release.changed, joinList(sentence.release.kinds, t))
            }}
        />
    ) : (
        t('action.sentence.releaseNone')
    )

    const where = [...sentence.places, ...sentence.missing]
    const places = where.length ? (
        <Trans
            i18nKey="action.sentence.places"
            ns="build"
            values={{
                places: (
                    <Joined
                        other={other}
                        last={last}
                        items={[
                            ...sentence.places.map((place) => ({
                                key: place.id,
                                node: part('availability', place.changed, null, place)
                            })),
                            ...sentence.missing.map((place) => ({
                                key: `missing-${place.id}`,
                                node: part(
                                    'availability',
                                    place.changed,
                                    t('actions.missing', { id: place.id })
                                )
                            }))
                        ]}
                    />
                )
            }}
        />
    ) : null

    const asks = sentence.asks.length
        ? sentence.asks.map((ask, index) => {
              const what = askWords(ask, t)
              const on = ask.on ? t('action.sentence.asksOn', { places: joinAnd(ask.on, t) }) : ''
              const link = part('guards', ask.changed, what)

              return (
                  // biome-ignore lint/suspicious/noArrayIndexKey: asks have no other identity and hold no state
                  <Fragment key={`${index}-${what}`}>
                      {index === 0 ? (
                          <Trans i18nKey="action.sentence.asksFirst" ns="build" values={{ ask: link }} />
                      ) : (
                          <Trans i18nKey="action.sentence.asksNext" ns="build" values={{ ask: link }} />
                      )}
                      {on}
                  </Fragment>
              )
          })
        : null

    const runs = part(
        'executor',
        sentence.runs.changed,
        sentence.runs.value ?? sentence.runs.name ?? t('actions.nothingYet')
    )

    const inputs = sentence.inputs ? (
        <Trans
            i18nKey="action.sentence.withInputs"
            ns="build"
            values={{
                inputs: part(
                    'inputs',
                    sentence.inputsChanged,
                    t('action.sentence.inputCount', { count: sentence.inputs })
                )
            }}
        />
    ) : null

    const others = sentence.also.length ? (
        <>{t('action.sentence.mayAsk', { others: capital(alsoText(sentence.also, t)) })}</>
    ) : (
        ''
    )

    return (
        <p className="sentence">
            <Trans
                i18nKey={`action.sentence.${sentence.key}`}
                ns="build"
                values={{
                    article,
                    who,
                    nobody,
                    action: part('basics', sentence.labelChanged, sentence.label || t('actions.unnamed')),
                    release,
                    places,
                    asks,
                    runs: (
                        <Trans
                            i18nKey={
                                sentence.asks.length ? 'action.sentence.thenRuns' : 'action.sentence.runs'
                            }
                            ns="build"
                            values={{ runs }}
                        />
                    ),
                    inputs,
                    others
                }}
            />
        </p>
    )
}

/** One part of the sentence, which leads to the section that holds it. */
function PartLink({
    section,
    changed,
    at,
    onShow,
    place,
    children
}: {
    section: SectionName
    changed: boolean
    at: string | undefined
    onShow: (name: SectionName) => void
    place?: SentenceFacts['places'][number]
    children: ReactNode
}) {
    const { t } = useTranslation('build')

    return (
        <a
            href={`?${new URLSearchParams({ section, ...(at && { at }) })}`}
            className={[
                'sentence__part',
                place && 'sentence__part--place',
                changed && 'sentence__part--draft'
            ]
                .filter(Boolean)
                .join(' ')}
            onClick={(event) => {
                // Asked for in another tab or window, it is the browser's to do.
                if (event.metaKey || event.ctrlKey || event.shiftKey) return
                event.preventDefault()
                onShow(section)
            }}
        >
            {place ? (
                <PlaceFlag name={place.name} color={place.color} protected={place.protected} />
            ) : (
                children
            )}
            {changed && <span className="sr">{t('action.notLive')}</span>}
        </a>
    )
}

/** One line of a section, said from its key and the data it holds. */
function Line({ line }: { line: SectionLine }) {
    const { t } = useTranslation('build')

    return <Trans i18nKey={`action.line.${line.key}`} ns="build" values={lineValues(line, t)} />
}

type Word = ReturnType<typeof useTranslation<'build'>>['t']

/** The words of a section line: what is data is put as it is, what is a word of the page is said. */
function lineValues(line: SectionLine, t: Word): Record<string, unknown> {
    const values = line.values ?? {}
    const join = (words: readonly string[]) => joinAnd(words, t)

    switch (line.key) {
        case 'basicsHasId':
        case 'basicsNoId': {
            const style = String(values.style)
            const key = style === 'primary' ? 'styleMain' : style === 'danger' ? 'styleDanger' : 'stylePlain'

            return {
                id: <>{String(values.id ?? '')}</>,
                style: <>{t(`action.line.${key}`)}</>
            }
        }
        case 'availabilityAll':
        case 'availabilityKinds':
        case 'availabilityPlaces':
        case 'availabilityNone':
            return {
                types: <>{join(values.types as string[])}</>,
                places: (
                    <>
                        {join([
                            ...(values.where as string[]),
                            ...((values.missing as string[] | undefined) ?? []).map((id) =>
                                t('actions.missing', { id })
                            )
                        ])}
                    </>
                ),
                condition: <>{values.condition ? t('action.line.withCondition') : ''}</>
            }
        case 'executor':
            return {
                name: <>{String(values.name ?? '')}</>,
                value: (
                    <>
                        {values.value === undefined
                            ? ''
                            : t('action.line.executorValue', { value: String(values.value) })}
                    </>
                )
            }
        case 'guardsNothingMore':
        case 'guardsAsksMore':
            return {
                asks: <>{asksLine(values.asks as never, t)}</>,
                others: <>{alsoText(values.others as never, t)}</>
            }
        case 'guardsAsks':
            return { asks: <>{asksLine(values.asks as never, t)}</> }
        case 'lockGroup':
            return { group: <>{String(values.group ?? '')}</>, lock: <>{lockWord(values.scope, t)}</> }
        case 'lock':
            return { lock: <>{capital(lockWord(values.scope, t))}</> }
        case 'rulesNames':
            return { count: values.naming }
        case 'rulesUnread':
            return { count: values.unread }
        case 'rulesBoth':
            return {
                names: <>{t('action.line.rulesNames', { count: values.naming })}</>,
                count: values.unread
            }
        case 'result':
            return { mode: <>{resultWord(values.mode, t)}</>, timeout: <>{String(values.timeout)}</> }
        case 'notifyAlso':
            return { count: values.there }
        case 'notifyMissing':
            return { missing: <>{missingWord(values.missing as string[], t)}</> }
        case 'notifyBoth':
            return { count: values.there, missing: <>{missingWord(values.missing as string[], t)}</> }
        default:
            return values
    }
}

const asksLine = (asks: Parameters<typeof asksWords>[0], t: Word) => {
    const said = asksWords(asks, t)

    return said === '' ? said : capital(said)
}

const lockWord = (scope: unknown, t: Word): string => {
    const known = LOCK_SCOPES.find((each) => each === scope)

    return known ? t(`action.line.lockWord.${known}`) : (asWritten(scope) ?? '')
}

const resultWord = (mode: unknown, t: Word): string => {
    if (mode === undefined) return t('action.line.mode.asExecutor')
    const known = RESULT_MODES.find((each) => each === mode)

    return known ? t(`action.line.mode.${known}`) : (asWritten(mode) ?? '')
}

const missingWord = (missing: readonly string[], t: Word) =>
    missing.map((id) => t('actions.missing', { id })).join(t('actions.asksJoinOther'))

/** How much is wrong or doubtful under one heading. */
function Count({ found }: { found: readonly Located[] }) {
    const { t } = useTranslation('build')
    const errors = found.filter((issue) => issue.severity === 'error').length
    const warnings = found.length - errors

    if (errors) {
        return (
            <span className="fault">
                <ErrorIcon />
                <span>{t('actions.toFix', { count: errors })}</span>
            </span>
        )
    }
    if (!warnings) return null

    return (
        <span className="care">
            <WarnIcon />
            {t('draft.warning', { count: warnings })}
        </span>
    )
}

/** The first of what is wrong with the action, or else doubtful, and the way to it. */
function ToFix({ found, onShow }: { found: readonly Located[]; onShow: (name: SectionName) => void }) {
    const { t } = useTranslation('build')
    const errors = found.filter((issue) => issue.severity === 'error')
    const first = errors[0] ?? found[0]
    if (!first) return null
    const many = errors.length
        ? t('actions.toFix', { count: errors.length })
        : t('draft.warning', { count: found.length })

    return (
        <p className={errors.length ? 'fault' : 'care'}>
            {errors.length ? <ErrorIcon /> : <WarnIcon />}
            <button type="button" className="underline" onClick={() => onShow(sectionOf(first))}>
                <Trans
                    i18nKey="action.fixLine"
                    ns="build"
                    values={{ said: <>{many}</>, message: <Finding issue={first} /> }}
                />
            </button>
        </p>
    )
}
