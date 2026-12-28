// SPDX-License-Identifier: Apache-2.0
// A project's runs (05 §8): newest first, filtered in the URL so that a list can be shared, and read again
// while one of them is under way.

import { RUN_SOURCES, RUN_STATUSES } from '@grantgate/config-model'
import { GateIcon, SearchIcon } from '@grantgate/ui'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
    ApiError,
    isRefused,
    type PublishedConfig,
    type RunFilter,
    type RunFilters,
    type RunRow
} from '../api.ts'
import { OrgGate, type PinnedOrganization, useAskAgainOnError } from '../org-gate.tsx'
import { PlaceFlag } from '../place-flag.tsx'
import { runStatusWord, StatusStamp } from '../status.tsx'
import { ErrorNote } from '../ui.tsx'
import { type Place, placesOf } from './release-ran.ts'
import { isWaiting, pagedEvery, pollEvery, tryAgain, useNow } from './release-runs.tsx'
import { ProjectNotes, publishedName, Waiting } from './releases.tsx'
import { isOver } from './run-outcome.ts'
import { nameOf, Source, sourceWord, tailOf, Who } from './run-who.tsx'
import { dayText, durationText, timeText } from './shown.ts'

/** Each filter of the URL, and the API's name for it. A new one is a line here and a choice in the bar. */
const SENDS = {
    status: 'status',
    action: 'actionId',
    place: 'environmentId',
    who: 'requester',
    source: 'source',
    since: 'since',
    until: 'until'
} as const

/** The list's filters as the URL holds them. */
export type RunSearch = Partial<Record<keyof typeof SENDS, string>>

/** A value Grant does not know is kept and sent: the server's answer says what is wrong with it. */
export function readRunSearch(search: Record<string, unknown>): RunSearch {
    return Object.fromEntries(
        Object.keys(SENDS).flatMap((key) => {
            const value = search[key]

            return typeof value === 'string' && value !== '' ? [[key, value]] : []
        })
    )
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/

/** The parts of a day written as `2026-12-01`, where the calendar has it. */
function dayOf(value: string) {
    const [year, month, day] = DAY.exec(value)?.slice(1).map(Number) ?? []
    if (year === undefined || month === undefined || day === undefined) return undefined
    const at = new Date(year, month - 1, day)
    // A day that is not there, as 31 June or month 13, would be taken for another, and so would a year
    // under 100.
    const same = at.getFullYear() === year && at.getMonth() === month - 1 && at.getDate() === day

    return same ? { year, month, day } : undefined
}

/**
 * A day of the address as the API takes it, on the reader's calendar: from its start for `since`, to its end
 * for `until`. Anything else is sent as written, for the server to say what is wrong with it.
 */
function instantOf(value: string, toItsEnd: boolean) {
    const day = dayOf(value)
    if (!day) return value
    const at = new Date(day.year, day.month - 1, toItsEnd ? day.day + 1 : day.day)

    // The API reads no year after 9999.
    return new Date(Math.min(at.getTime(), Date.UTC(9999, 11, 31, 23, 59, 59, 999))).toISOString()
}

const filterOf = (search: RunSearch): RunFilter =>
    Object.fromEntries(
        Object.entries(search).map(([key, value]) => [
            SENDS[key as keyof RunSearch],
            key === 'since' || key === 'until' ? instantOf(value, key === 'until') : value
        ])
    )

/** Those who asked, as options: two of one name, or of none, are told apart by the end of their ids. */
function requesterOptions(items: RunFilters['requesters']['items']): Array<[string, string]> {
    const names = items.map(nameOf)

    return items.map((who) => {
        const name = nameOf(who)
        const tail = tailOf(who) ?? (names.indexOf(name) === names.lastIndexOf(name) ? '' : who.id.slice(-4))

        return [who.id, tail ? `${name} ·${tail}` : name]
    })
}

/** The actions of the published configuration, read loosely, as its environments are. */
function actionsOf(config: PublishedConfig | null | undefined) {
    const listed = config?.document.actions

    return (Array.isArray(listed) ? listed : []).flatMap((each): Array<[string, string]> => {
        const { id, label } = (each ?? {}) as Record<string, unknown>

        return typeof id === 'string' ? [[id, typeof label === 'string' ? label : id]] : []
    })
}

/** A project's name, and the project of the URL it was read for. */
interface Named {
    project: string
    name: string
}

export function Runs() {
    const { project } = useParams({ from: '/projects/$project/runs' })
    const { t } = useTranslation('operate')
    const [named, setNamed] = useState<Named>()
    const title = named?.project === project ? t('runs.titleOf', { project: named.name }) : t('runs.title')

    return (
        <OrgGate title={title} wide ownHeading>
            {(_me, organization) => (
                <RunList
                    key={project}
                    project={project}
                    title={title}
                    organization={organization}
                    onName={setNamed}
                />
            )}
        </OrgGate>
    )
}

type ListProps = {
    project: string
    title: string
    organization: PinnedOrganization
    onName: (named: Named) => void
}

type Pages = { pages: Array<{ items: RunRow[] }> } | undefined
const listed = (data: Pages) => data?.pages.flatMap((page) => page.items) ?? []

function RunList({ project, title, organization, onName }: ListProps) {
    const { t } = useTranslation('operate')
    const { t: common } = useTranslation()
    const search = useSearch({ from: '/projects/$project/runs' })
    const navigate = useNavigate({ from: '/projects/$project/runs' })
    const { id: org, client, stopped } = organization
    const config = useQuery({
        queryKey: ['config', org, project],
        queryFn: () => client.config(project),
        enabled: !stopped
    })
    const onReturn = ({ state }: { state: { error: Error | null; errorUpdatedAt: number } }) =>
        !isWaiting(state)
    const runs = useInfiniteQuery({
        queryKey: ['runs', org, project, search],
        queryFn: ({ pageParam }) => client.projectRuns(project, filterOf(search), pageParam),
        initialPageParam: null as string | null,
        getNextPageParam: (page) => page.nextCursor,
        enabled: !stopped,
        retry: tryAgain,
        refetchOnWindowFocus: onReturn,
        refetchOnReconnect: onReturn,
        refetchInterval: ({ state }) => pagedEvery(state, pollEvery(listed(state.data)))
    })
    useAskAgainOnError(runs.error)
    const filters = useQuery({
        queryKey: ['run-filters', org, project],
        queryFn: () => client.runFilters(project),
        enabled: !stopped,
        retry: tryAgain,
        refetchOnWindowFocus: onReturn,
        refetchOnReconnect: onReturn
    })
    useAskAgainOnError(filters.error)
    const requesters = filters.data?.requesters

    const name = publishedName(config.data)
    useEffect(() => {
        if (name) onName({ project, name })
    }, [name, project, onName])

    const items = listed(runs.data)
    const places = placesOf(config.data)
    const now = useNow(items.some((run) => run.status === 'running') ? 1000 : undefined)
    const narrowed = Object.keys(search).length > 0
    // Filters that the server refused are what can be changed. Any other refusal is not mended from here.
    const badFilter = runs.error instanceof ApiError && runs.error.status === 422

    const set = (change: RunSearch) =>
        void navigate({ search: (before) => readRunSearch({ ...before, ...change }), replace: true })
    const reset = () => void navigate({ search: {}, replace: true })
    const choices: Array<[keyof RunSearch, string, Array<[string, string]>]> = [
        ['status', t('runs.status'), RUN_STATUSES.map((status) => [status, runStatusWord(status)])],
        ['action', t('runs.action'), actionsOf(config.data)],
        ['place', t('runs.place'), places.map(({ id, name }) => [id, name])],
        ['who', t('runs.who'), requesterOptions(requesters?.items ?? [])],
        ['source', t('runs.from'), RUN_SOURCES.map((source) => [source, sourceWord(source)])]
    ]
    // Of a chosen one that is not listed: its runs name who asked. An id says nothing to who reads it, so
    // without a name it stands as a person's.
    const unlisted = (key: keyof RunSearch, chosen: string) => {
        if (key !== 'who') return chosen.split(',').join(', ')
        const found = items.find((run) => run.requester.id === chosen)?.requester

        return requesterOptions([found ?? { id: chosen, name: null }])[0]?.[1]
    }
    const chosenCount = Object.keys(search).length
    // Both fields are named here, where the API's sentence names one.
    const { since, until } = search
    const swapped = badFilter && since && until && instantOf(since, false) > instantOf(until, true)

    return (
        <>
            <h1 className="title">{title}</h1>
            <ProjectNotes project={project} organization={organization} saysAccess={false} />
            {/* On a phone the bar is moved sideways, and what is chosen may all be off screen. */}
            {narrowed && (
                <p className="text-sm md:hidden">
                    {t('runs.filtersCount', { count: chosenCount })} ·{' '}
                    <button type="button" className="underline" onClick={reset}>
                        {t('runs.resetFilters')}
                    </button>
                </p>
            )}
            <search className="bar bar--scroll" aria-label={t('runs.filter')}>
                {choices.map(([key, label, options]) => {
                    const chosen = search[key]

                    return (
                        <label key={key} className="pick">
                            <span className="text-ink-soft">{label}</span>
                            <select
                                value={chosen ?? ''}
                                onChange={(event) => set({ [key]: event.target.value })}
                            >
                                <option value="">{t('runs.any')}</option>
                                {options.map(([value, text]) => (
                                    <option key={value} value={value}>
                                        {text}
                                    </option>
                                ))}
                                {/* Several, or one that is not listed, as the URL has it. */}
                                {chosen && !options.some(([value]) => value === chosen) && (
                                    <option value={chosen}>{unlisted(key, chosen)}</option>
                                )}
                                {key === 'who' && requesters?.more && (
                                    <option disabled>{t('runs.notEveryone')}</option>
                                )}
                            </select>
                        </label>
                    )
                })}
                {/* The two wrap together. */}
                <div className="flex gap-2">
                    <DayPick
                        label={t('runs.since')}
                        value={search.since ?? ''}
                        max={search.until ?? LAST_DAY}
                        onPick={(since) => set({ since })}
                    />
                    <DayPick
                        label={t('runs.until')}
                        value={search.until ?? ''}
                        min={search.since}
                        max={LAST_DAY}
                        onPick={(until) => set({ until })}
                    />
                </div>
            </search>
            {/* A project that is not there fails every read: the list's refusal says it. */}
            {/* Only without a list of them: what was read before still serves. */}
            {!runs.error && !filters.data && (
                <ErrorNote error={filters.error}>
                    <p>{t('runs.noWhoListed')}</p>
                    {!isRefused(filters.error) && (
                        <p>
                            <button
                                type="button"
                                className="btn btn--s"
                                onClick={() => void filters.refetch()}
                            >
                                {t('runs.readAgain')}
                            </button>
                        </p>
                    )}
                </ErrorNote>
            )}
            {runs.isLoading && <Waiting label={t('runs.loading')} />}
            {runs.isPending && runs.isPaused && (
                <p className="text-sm" role="status">
                    {t('runs.offline')}
                </p>
            )}
            <ErrorNote error={swapped ? { message: t('runs.swappedDates') } : runs.error}>
                {runs.isFetchNextPageError && <p>{t('runs.olderNotShown')}</p>}
                {runs.isRefetchError && <p>{t('runs.stale')}</p>}
            </ErrorNote>
            {runs.error && (badFilter ? narrowed : !isRefused(runs.error)) && (
                <p>
                    <button
                        type="button"
                        className="btn btn--s"
                        onClick={badFilter ? reset : () => void runs.refetch()}
                    >
                        {badFilter ? t('runs.resetFilters') : t('runs.readAgain')}
                    </button>
                </p>
            )}
            {/* A project that is not there fails both: say it once. */}
            {!runs.error && <ErrorNote error={config.error} />}
            {runs.data && items.length === 0 && (
                <NothingRun project={project} narrowed={narrowed} reset={reset} />
            )}
            {items.length > 0 && (
                <table className="ledger ledger--go">
                    <thead>
                        <tr>
                            <th scope="col">{t('runs.colRun')}</th>
                            <th scope="col">{t('runs.colRelease')}</th>
                            <th scope="col">{t('runs.colPlace')}</th>
                            <th scope="col">{t('runs.colHow')}</th>
                            <th scope="col">{t('runs.colWho')}</th>
                            <th scope="col">{t('runs.colAsked')}</th>
                            <th scope="col" className="ledger__end">
                                {t('runs.colTook')}
                            </th>
                        </tr>
                    </thead>
                    <tbody>
                        {items.map((run) => (
                            <Row
                                key={run.id}
                                project={project}
                                run={run}
                                places={places}
                                reading={config.isPending}
                                now={now}
                            />
                        ))}
                    </tbody>
                </table>
            )}
            {runs.hasNextPage && (
                <p>
                    <button
                        type="button"
                        className="btn"
                        disabled={runs.isFetchingNextPage}
                        onClick={() => void runs.fetchNextPage()}
                    >
                        {runs.isFetchingNextPage ? common('loading.generic') : t('runs.loadOlder')}
                    </button>
                </p>
            )}
        </>
    )
}

/** The last day a date field takes: a longer year is none the API reads. */
const LAST_DAY = '9999-12-31'

type DayPickProps = {
    label: string
    value: string
    min?: string | undefined
    max?: string | undefined
    onPick: (day: string) => void
}

/**
 * A day to narrow by. What is typed is applied once it is a whole day, and on Enter or on leaving the field
 * it is applied or put back, so that the field never says other than the list.
 */
function DayPick({ label, value, onPick, ...limits }: DayPickProps) {
    const [typed, setTyped] = useState(value)
    const [from, setFrom] = useState(value)
    // Kept while the field has the focus: it does not turn into another under the person's hands.
    const [kept, setKept] = useState<'date' | 'text'>()
    if (from !== value) {
        setFrom(value)
        setTyped(value)
    }
    // A day field would show nothing of what is not a day of the calendar.
    const type = kept ?? (value === '' || dayOf(value) ? 'date' : 'text')
    const leave = (field: HTMLInputElement) => {
        const written = field.value
        // A day field half filled in has no value, and is not the same as an empty one.
        const whole = written === '' ? !field.validity.badInput : !!dayOf(written)
        if (type === 'date' && !whole) {
            field.value = value
            setTyped(value)
        } else if (written !== value) {
            onPick(written)
        }
    }

    return (
        <label className="pick">
            <span className="text-ink-soft">{label}</span>
            <input
                type={type}
                value={typed}
                {...limits}
                onFocus={() => setKept(type)}
                onBlur={(event) => {
                    setKept(undefined)
                    leave(event.target)
                }}
                onKeyDown={(event) => event.key === 'Enter' && leave(event.currentTarget)}
                onChange={(event) => {
                    const day = event.target.value
                    setTyped(day)
                    // A year typed digit by digit passes through years that are none.
                    if (type === 'date' && (day === '' || (dayOf(day) && day >= '1000'))) onPick(day)
                }}
            />
        </label>
    )
}

/** How long it ran, or has been running; else what can be said of one with no start time. */
function Took({ run, now }: { run: RunRow; now: number }) {
    const { t } = useTranslation('operate')
    const soft = (text: string, why?: string) => (
        <span className="text-ink-soft" title={why}>
            {text}
            {why && <span className="sr">. {why}.</span>}
        </span>
    )

    if (run.startedAt) {
        // Sent and not heard of again, both times are the moment it was sent: no length of a run.
        if (run.finishedAt === run.startedAt) return soft(t('runs.notTimed'), t('runs.didNotSee'))
        const end = run.finishedAt ? Date.parse(run.finishedAt) : null
        const from = Date.parse(run.startedAt)

        if (end !== null) return durationText(end - from, true)
        // One that is going has run for a second at least, whatever the two clocks say.
        return isOver(run.status) ? (
            soft(t('runs.notKnown'))
        ) : (
            <>{durationText(Math.max(1000, now - from), true)}</>
        )
    }

    if (run.unstarted === 'never') return soft(t('runs.neverRan'))

    return run.unstarted === 'not_yet'
        ? soft(t('runs.notYet'))
        : soft(t('runs.notKnown'), t('runs.providerMayHave'))
}

/** Where it ran. A flag says whether a place is protected, so it waits for the configuration that knows. */
function RanAt({ run, places, reading }: { run: RunRow; places: Place[]; reading: boolean }) {
    const { t } = useTranslation('operate')
    if (!run.environment) return <span className="text-ink-soft">{t('runs.noEnvironment')}</span>
    if (reading) return <span className="sr">{t('runs.reading')}</span>

    const place = places.find(({ id }) => id === run.environment?.id)

    return place ? (
        <PlaceFlag name={run.environment.name} color={place.color} protected={place.protected} />
    ) : (
        <span>{run.environment.name}</span>
    )
}

type RowProps = { project: string; run: RunRow; places: Place[]; reading: boolean; now: number }

function Row({ project, run, places, reading, now }: RowProps) {
    const { t } = useTranslation('operate')
    return (
        <tr>
            <th scope="row">
                <Link
                    to="/projects/$project/runs/$number"
                    params={{ project, number: String(run.number) }}
                    className="ledger__free cover"
                >
                    <span className="text-ink-soft">#{run.number}</span> {run.action.label}
                </Link>
            </th>
            <td data-label={t('runs.colRelease')}>
                {run.release.tag === null ? (
                    <span className="ledger__free text-ink-soft">{t('runs.notKept')}</span>
                ) : (
                    <span className="ledger__free">{run.release.tag}</span>
                )}
            </td>
            <td data-label={t('runs.colPlace')}>
                <RanAt run={run} places={places} reading={reading} />
            </td>
            <td data-label={t('runs.colHow')}>
                <StatusStamp run={run.status} />
            </td>
            <td data-label={t('runs.colWho')}>
                <span className="who">
                    <Who who={run.requester} />
                    <Source source={run.source} />
                </span>
            </td>
            <td data-label={t('runs.colAsked')} className="text-ink-soft">
                <time dateTime={run.createdAt} title={timeText(run.createdAt)}>
                    {dayText(run.createdAt, now)}
                </time>
            </td>
            <td data-label={t('runs.colTook')} className="ledger__end">
                <Took run={run} now={now} />
            </td>
        </tr>
    )
}

function NothingRun({ project, narrowed, reset }: { project: string; narrowed: boolean; reset: () => void }) {
    const { t } = useTranslation('operate')
    const heading = narrowed ? t('runs.noMatches') : t('runs.nothingYet')
    const words = narrowed ? t('runs.tryOther') : t('runs.nothingBody')

    return (
        <div className="empty">
            <span className="empty__line" aria-hidden="true">
                {narrowed ? <SearchIcon /> : <GateIcon state="open" />}
            </span>
            <h2 className="h">{heading}</h2>
            <p className="text-ink-soft">{words}</p>
            <p>
                {narrowed ? (
                    <button type="button" className="btn" onClick={reset}>
                        {t('runs.resetFilters')}
                    </button>
                ) : (
                    <Link to="/projects/$project/releases" params={{ project }} className="btn btn--main">
                        {t('runs.openReleases')}
                    </Link>
                )}
            </p>
        </div>
    )
}
