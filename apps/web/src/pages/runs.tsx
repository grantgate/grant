// SPDX-License-Identifier: Apache-2.0
// A project's runs (05 §8): newest first, filtered in the URL so that a list can be shared, and read again
// while one of them is under way.

import { RUN_STATUSES } from '@grantgate/config-model'
import { GateIcon, PlaceFlag, runStatusWord, SearchIcon, StatusStamp } from '@grantgate/ui'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { ApiError, isRefused, type PublishedConfig, type RunFilter, type RunRow } from '../api.ts'
import { OrgGate, type PinnedOrganization, useAskAgainOnError } from '../org-gate.tsx'
import { ErrorNote } from '../ui.tsx'
import { type Place, placesOf } from './release-ran.ts'
import { isWaiting, pagedEvery, pollEvery, tryAgain, useNow } from './release-runs.tsx'
import { ProjectNotes, publishedName, Waiting } from './releases.tsx'
import { isOver, whyNotKnown } from './run-outcome.ts'
import { Source, Who } from './run-who.tsx'
import { dayText, durationText, timeText } from './shown.ts'

/** Each filter of the URL, and the API's name for it. A new one is a line here and a choice in the bar. */
const SENDS = { status: 'status', action: 'actionId', place: 'environmentId' } as const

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

const filterOf = (search: RunSearch): RunFilter =>
    Object.fromEntries(Object.entries(search).map(([key, value]) => [SENDS[key as keyof RunSearch], value]))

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
    const [named, setNamed] = useState<Named>()
    const title = named?.project === project ? `Runs of ${named.name}` : 'Runs'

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
        ['status', 'Status', RUN_STATUSES.map((status) => [status, runStatusWord(status)])],
        ['action', 'Action', actionsOf(config.data)],
        ['place', 'Place', places.map(({ id, name }) => [id, name])]
    ]

    return (
        <>
            <h1 className="title">{title}</h1>
            <ProjectNotes project={project} organization={organization} saysAccess={false} />
            <search className="bar" aria-label="Filter runs">
                {choices.map(([key, label, options]) => {
                    const chosen = search[key]

                    return (
                        <label key={key} className="pick">
                            <span className="text-ink-soft">{label}</span>
                            <select
                                value={chosen ?? ''}
                                onChange={(event) => set({ [key]: event.target.value })}
                            >
                                <option value="">Any</option>
                                {options.map(([value, text]) => (
                                    <option key={value} value={value}>
                                        {text}
                                    </option>
                                ))}
                                {/* Several, or one the configuration no longer has, as the URL has it. */}
                                {chosen && !options.some(([value]) => value === chosen) && (
                                    <option value={chosen}>{chosen.split(',').join(', ')}</option>
                                )}
                            </select>
                        </label>
                    )
                })}
            </search>
            {runs.isLoading && <Waiting label="Loading runs…" />}
            {runs.isPending && runs.isPaused && (
                <p className="text-sm" role="status">
                    This browser is offline. The list is read once it is back online.
                </p>
            )}
            <ErrorNote error={runs.error}>
                {runs.isFetchNextPageError && <p>So the older runs are not shown.</p>}
                {runs.isRefetchError && <p>So this list may be out of date.</p>}
            </ErrorNote>
            {runs.error && (badFilter ? narrowed : !isRefused(runs.error)) && (
                <p>
                    <button
                        type="button"
                        className="btn btn--s"
                        onClick={badFilter ? reset : () => void runs.refetch()}
                    >
                        {badFilter ? 'Reset filters' : 'Read again'}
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
                            <th scope="col">Run</th>
                            <th scope="col">Release</th>
                            <th scope="col">Place</th>
                            <th scope="col">How it went</th>
                            <th scope="col">Who</th>
                            <th scope="col">Asked</th>
                            <th scope="col" className="ledger__end">
                                Took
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
                        {runs.isFetchingNextPage ? 'Loading…' : 'Load older runs'}
                    </button>
                </p>
            )}
        </>
    )
}

/** How long it ran, or has been running; else what can be said of one with no start time. */
function Took({ run, now }: { run: RunRow; now: number }) {
    const soft = (text: string, why?: string) => (
        <span className="text-ink-soft" title={why}>
            {text}
            {why && <span className="sr">. {why}.</span>}
        </span>
    )

    if (run.startedAt) {
        // Sent and not heard of again, both times are the moment it was sent: no length of a run.
        if (run.finishedAt === run.startedAt) return soft('Not timed', 'Grant did not see it run')
        const end = run.finishedAt ? Date.parse(run.finishedAt) : null
        const from = Date.parse(run.startedAt)

        if (end !== null) return <>{durationText(end - from)}</>
        // One that is going has run for a second at least, whatever the two clocks say.
        return isOver(run.status) ? soft('Not known') : <>{durationText(Math.max(1000, now - from))}</>
    }

    if (run.unstarted === 'never') return soft('Never ran')

    return run.unstarted === 'not_yet' ? soft('Not yet') : soft('Not known', whyNotKnown(run))
}

/** Where it ran. A flag says whether a place is protected, so it waits for the configuration that knows. */
function RanAt({ run, places, reading }: { run: RunRow; places: Place[]; reading: boolean }) {
    if (!run.environment) return <span className="text-ink-soft">No environment</span>
    if (reading) return <span className="sr">Reading</span>

    const place = places.find(({ id }) => id === run.environment?.id)

    return place ? (
        <PlaceFlag name={run.environment.name} color={place.color} protected={place.protected} />
    ) : (
        <span>{run.environment.name}</span>
    )
}

type RowProps = { project: string; run: RunRow; places: Place[]; reading: boolean; now: number }

function Row({ project, run, places, reading, now }: RowProps) {
    return (
        <tr>
            <th scope="row">
                <span className="ledger__free">
                    <span className="text-ink-soft">#{run.number}</span> {run.action.label}
                </span>
            </th>
            <td data-label="Release">
                {run.release.tag === null ? (
                    <span className="ledger__free text-ink-soft">Not kept</span>
                ) : (
                    <Link
                        to="/projects/$project/releases/$releaseId"
                        params={{ project, releaseId: run.release.id }}
                        className="ledger__free cover"
                    >
                        {run.release.tag}
                    </Link>
                )}
            </td>
            <td data-label="Place">
                <RanAt run={run} places={places} reading={reading} />
            </td>
            <td data-label="How it went">
                <StatusStamp run={run.status} />
            </td>
            <td data-label="Who">
                <span className="who">
                    <Who who={run.requester} />
                    <Source source={run.source} />
                </span>
            </td>
            <td data-label="Asked" className="text-ink-soft">
                <time dateTime={run.createdAt} title={timeText(run.createdAt)}>
                    {dayText(run.createdAt, now)}
                </time>
            </td>
            <td data-label="Took" className="ledger__end">
                <Took run={run} now={now} />
            </td>
        </tr>
    )
}

function NothingRun({ project, narrowed, reset }: { project: string; narrowed: boolean; reset: () => void }) {
    const [heading, words] = narrowed
        ? ['No run matches these filters.', 'Try other filters, or reset them.']
        : [
              'Nothing has run in this project yet',
              'Open a release and press one of its actions. Each press is kept here, with who asked and how it went.'
          ]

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
                        Reset filters
                    </button>
                ) : (
                    <Link to="/projects/$project/releases" params={{ project }} className="btn btn--main">
                        Open releases
                    </Link>
                )}
            </p>
        </div>
    )
}
