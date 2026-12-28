// SPDX-License-Identifier: Apache-2.0
// The overview (05 §4): what waits for the person first, what runs now, and the latest release that succeeded
// in each place of each project. It reads only the three overview routes, as the server decides who may act.

import { COLOR_TOKENS, type ColorToken } from '@grantgate/config-model'
import { GateIcon, ShieldIcon, Stamp } from '@grantgate/ui'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { type CSSProperties, type ReactNode, useMemo } from 'react'
import {
    apiFor,
    isRefused,
    type OverviewNeed,
    type OverviewPlace,
    type OverviewProject,
    type OverviewRun
} from '../api.ts'
import { OrgGate, type PinnedOrganization, useAskAgainOnError } from '../org-gate.tsx'
import { runStatusWord, StatusStamp } from '../status.tsx'
import { ErrorNote } from '../ui.tsx'
import {
    isWaiting,
    pagedEvery,
    pollEvery,
    READ_WAITING,
    tryAgain,
    useNow,
    waitAsAsked
} from './release-runs.tsx'
import { Waiting } from './releases.tsx'
import { nameOf } from './run-who.tsx'
import { ageText, durationText, timeText } from './shown.ts'

/** Even with nothing under way, the front page reads again each minute: something may have arrived. */
const READ_IDLE = 60_000
const colorOf = (color: string | null): ColorToken => COLOR_TOKENS.find((token) => token === color) ?? 'gray'
const onReturn = ({ state }: { state: { error: Error | null; errorUpdatedAt: number } }) => !isWaiting(state)

type Client = ReturnType<typeof apiFor>
type BlockProps = { viewer: string; organization: PinnedOrganization; client: Client }
type BlockQuery = {
    isLoading: boolean
    isPending: boolean
    isPaused: boolean
    error: Error | null
    data: unknown
    refetch: () => unknown
    isRefetchError?: boolean
    isFetchNextPageError?: boolean
}

export function Overview() {
    return (
        <OrgGate title="Overview" wide>
            {(me, organization) => <Dashboard viewer={me.user.id} organization={organization} />}
        </OrgGate>
    )
}

function Dashboard({ viewer, organization }: { viewer: string; organization: PinnedOrganization }) {
    const client = useMemo(() => apiFor(organization.id, viewer), [organization.id, viewer])

    return (
        <div className="overview" hidden={organization.someoneElse}>
            <Needs viewer={viewer} organization={organization} client={client} />
            <Running viewer={viewer} organization={organization} client={client} />
            <Projects viewer={viewer} organization={organization} client={client} />
            <p className="text-sm">
                <Link to="/organizations" className="underline">
                    Organizations and account
                </Link>
            </p>
        </div>
    )
}

function Block({
    query,
    label,
    stale,
    note,
    retry,
    children
}: {
    query: BlockQuery
    label: string
    stale?: boolean
    note?: ReactNode
    retry?: () => unknown
    children: ReactNode
}) {
    return (
        <>
            {query.isLoading && <Waiting label={label} />}
            {query.isPending && query.isPaused && (
                <p className="text-sm" role="status">
                    This browser is offline. This list is read once it is back online.
                </p>
            )}
            {query.error && (
                <>
                    <ErrorNote error={query.error}>
                        {(stale ?? query.data !== undefined) && <p>So this list may be out of date.</p>}
                        {note}
                    </ErrorNote>
                    {!isRefused(query.error) && (
                        <p>
                            <button
                                type="button"
                                className="btn btn--s"
                                onClick={() => void (retry ? retry() : query.refetch())}
                            >
                                Read again
                            </button>
                        </p>
                    )}
                </>
            )}
            {children}
        </>
    )
}

const when = (at: string, now: number) => (
    <time dateTime={at} title={timeText(at)}>
        {ageText(at, now)}
    </time>
)

function Needs({ viewer, organization, client }: BlockProps) {
    const { id: org, stopped } = organization
    const query = useQuery({
        queryKey: ['overview', 'needs-you', org, viewer],
        queryFn: () => client.overviewNeedsYou(),
        enabled: !stopped,
        retry: tryAgain,
        refetchOnWindowFocus: onReturn,
        refetchOnReconnect: onReturn,
        refetchInterval: ({ state }) =>
            !isRefused(state.error) &&
            (waitAsAsked(state.error) ||
                pollEvery(
                    (state.data?.items ?? []).flatMap((item) =>
                        item.kind === 'config_approval' ? [] : [item.run]
                    )
                ) ||
                (state.error !== null ? READ_WAITING : READ_IDLE))
    })
    useAskAgainOnError(query.error)
    const now = useNow()
    const items = query.data?.items ?? []

    return (
        <section aria-labelledby="overview-needs">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 mb-3">
                <h2 className="h" id="overview-needs">
                    Needs you
                </h2>
            </div>
            <Block query={query} label="Loading what needs you…">
                {query.data && items.length === 0 && !query.data.more && (
                    <p className="text-ink-soft">You’re all caught up.</p>
                )}
                {items.length > 0 && (
                    <ol className="rows overview-rows">
                        {items.map((item) => (
                            <Need
                                key={
                                    item.kind === 'config_approval'
                                        ? `config-${item.revisionId}`
                                        : item.run.id
                                }
                                item={item}
                                now={now}
                            />
                        ))}
                    </ol>
                )}
                {query.data?.more && (
                    <p className="text-sm text-ink-soft">
                        The list is not whole: there may be more waiting than are shown.
                    </p>
                )}
            </Block>
        </section>
    )
}

function Need({ item, now }: { item: OverviewNeed; now: number }) {
    if (item.kind === 'config_approval') {
        return (
            <li>
                <Stamp tone="wait" glyph="wait">
                    Awaiting approval
                </Stamp>
                <div className="rows__main">
                    <p className="rows__name">Approve the configuration change</p>
                    <p className="text-sm text-ink-soft">
                        {item.project.name}
                        {item.submittedBy && ` · sent by ${nameOf(item.submittedBy)}`} ·{' '}
                        {when(item.since, now)}
                    </p>
                </div>
                <Link
                    to="/projects/$project"
                    params={{ project: item.project.slug }}
                    className="btn btn--s btn--main"
                    aria-label={`Review the configuration change of ${item.project.name}`}
                >
                    Review
                </Link>
            </li>
        )
    }

    const { run } = item
    const tag = run.release.tag ?? run.release.version ?? 'Release not kept'
    const place = run.environment ? ` on ${run.environment.name}` : ''
    const [title, main] =
        item.kind === 'approval'
            ? [`Approve ${run.action.label}`, true]
            : item.kind === 'hand_work'
              ? [`Finish ${run.action.label} by hand`, false]
              : item.kind === 'failed'
                ? [`Run #${run.number} ${run.action.label} ${runStatusWord(run.status).toLowerCase()}`, false]
                : [`Run #${run.number} ${run.action.label} has gone quiet`, false]
    const detail =
        item.kind === 'approval'
            ? `asked by ${nameOf(run.requester)} · run #${run.number} · `
            : item.kind === 'stalled'
              ? 'last heard '
              : item.kind === 'failed'
                ? ''
                : `run #${run.number} · `

    return (
        <li>
            {item.kind === 'stalled' ? (
                <Stamp tone="quiet" glyph="queue">
                    No updates
                </Stamp>
            ) : (
                <StatusStamp run={run.status} />
            )}
            <div className="rows__main">
                <p className="rows__name">{title}</p>
                <p className="text-sm text-ink-soft">
                    {run.project.name} · {tag}
                    {place} · {detail}
                    {when(item.since, now)}
                </p>
            </div>
            <Link
                to="/projects/$project/runs/$number"
                params={{ project: run.project.slug, number: String(run.number) }}
                className={`btn btn--s${main ? ' btn--main' : ''}`}
                aria-label={`${main ? 'Review' : 'Open'} run #${run.number} of ${run.project.name}`}
            >
                {main ? 'Review' : 'Open run'}
            </Link>
        </li>
    )
}

function Running({ viewer, organization, client }: BlockProps) {
    const { id: org, stopped } = organization
    const query = useQuery({
        queryKey: ['overview', 'running', org, viewer],
        queryFn: () => client.overviewRunning(),
        enabled: !stopped,
        retry: tryAgain,
        refetchOnWindowFocus: onReturn,
        refetchOnReconnect: onReturn,
        refetchInterval: ({ state }) =>
            !isRefused(state.error) &&
            (waitAsAsked(state.error) ||
                pollEvery(state.data?.items ?? []) ||
                (state.error !== null ? READ_WAITING : READ_IDLE))
    })
    useAskAgainOnError(query.error)
    const items = query.data?.items ?? []
    const now = useNow(items.some((run) => run.status === 'running') ? 1000 : undefined)

    return (
        <section aria-labelledby="overview-running">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 mb-3">
                <h2 className="h" id="overview-running">
                    Running now
                </h2>
            </div>
            <Block query={query} label="Loading runs under way…">
                {query.data && items.length === 0 && <p className="text-ink-soft">Nothing is running now.</p>}
                {items.length > 0 && (
                    <ul className="rows overview-rows">
                        {items.map((run) => (
                            <RunRow key={run.id} run={run} now={now} />
                        ))}
                    </ul>
                )}
                {query.data?.more && (
                    <p className="text-sm text-ink-soft">
                        There are more runs under way than are shown here.
                    </p>
                )}
            </Block>
        </section>
    )
}

function RunRow({ run, now }: { run: OverviewRun; now: number }) {
    const tag = run.release.tag ?? run.release.version ?? 'Release not kept'
    const place = run.environment ? ` on ${run.environment.name}` : ''
    const elapsed =
        run.startedAt !== null ? durationText(Math.max(1000, now - Date.parse(run.startedAt))) : 'Not started'

    return (
        <li>
            <StatusStamp run={run.status} />
            <div className="rows__main">
                <Link
                    to="/projects/$project/runs/$number"
                    params={{ project: run.project.slug, number: String(run.number) }}
                    className="rows__name"
                >
                    #{run.number} {run.action.label}
                </Link>
                <p className="text-sm text-ink-soft">
                    {run.project.name} · {tag}
                    {place} · asked by {nameOf(run.requester)} · {when(run.createdAt, now)}
                </p>
            </div>
            {run.startedAt !== null ? (
                <time
                    className="text-sm text-ink-soft"
                    dateTime={run.startedAt}
                    title={timeText(run.startedAt)}
                >
                    {elapsed}
                </time>
            ) : (
                <span className="text-sm text-ink-soft">{elapsed}</span>
            )}
        </li>
    )
}

interface Lane {
    key: string
    places: OverviewPlace[]
    projects: OverviewProject[]
}

function lanesOf(projects: OverviewProject[]): Lane[] {
    const lanes: Lane[] = []

    for (const project of projects) {
        if (project.environments.length === 0) continue
        const key = JSON.stringify(
            project.environments.map(({ id, name, color, protected: guarded }) => [id, name, color, guarded])
        )
        const found = lanes.find((lane) => lane.key === key)
        if (found) found.projects.push(project)
        else lanes.push({ key, places: project.environments, projects: [project] })
    }

    return lanes
}

function Projects({ viewer, organization, client }: BlockProps) {
    const { id: org, stopped } = organization
    const query = useInfiniteQuery({
        queryKey: ['overview', 'environments', org, viewer],
        queryFn: ({ pageParam }) => client.overviewEnvironments(pageParam),
        initialPageParam: null as string | null,
        getNextPageParam: (page) => page.nextCursor,
        enabled: !stopped,
        retry: tryAgain,
        refetchOnWindowFocus: onReturn,
        refetchOnReconnect: onReturn,
        refetchInterval: ({ state }) =>
            pagedEvery(
                state,
                pollEvery(
                    state.data?.pages.flatMap((page) =>
                        page.items.flatMap((project) =>
                            project.environments.flatMap((place) => (place.newest ? [place.newest] : []))
                        )
                    ) ?? []
                ) || (state.error === null ? READ_IDLE : false)
            )
    })
    useAskAgainOnError(query.error)
    const now = useNow()
    const projects = query.data?.pages.flatMap((page) => page.items) ?? []
    const lanes = lanesOf(projects)
    const unpublished = projects.filter((project) => project.environments.length === 0)

    return (
        <section aria-labelledby="overview-where">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 mb-3">
                <h2 className="h" id="overview-where">
                    Where every release stands
                </h2>
                <p className="text-sm text-ink-soft">The latest release that succeeded in each place</p>
            </div>
            <Block
                query={query}
                label="Loading projects…"
                stale={query.isRefetchError}
                note={query.isFetchNextPageError && <p>So the rest of the projects are not shown.</p>}
                retry={query.isFetchNextPageError ? () => query.fetchNextPage() : undefined}
            >
                {query.data && projects.length === 0 && <FirstProject />}
                {lanes.map((lane) => (
                    <LaneView key={lane.key} lane={lane} now={now} />
                ))}
                {unpublished.length > 0 && (
                    <ul className="rows">
                        {unpublished.map((project) => (
                            <li key={project.id}>
                                <div className="rows__main">
                                    <Link
                                        to="/projects/$project/releases"
                                        params={{ project: project.slug }}
                                        className="rows__name"
                                    >
                                        {project.name}
                                    </Link>
                                    <span className="rows__under">No environments published yet</span>
                                </div>
                                <Link
                                    to="/projects/$project"
                                    params={{ project: project.slug }}
                                    className="btn btn--s"
                                >
                                    Configure
                                </Link>
                            </li>
                        ))}
                    </ul>
                )}
                {query.hasNextPage && (
                    <p className="flex flex-wrap items-center gap-3 text-sm">
                        <span className="text-ink-soft">More projects are not shown yet.</span>
                        <button
                            type="button"
                            className="btn btn--s"
                            disabled={query.isFetchingNextPage}
                            onClick={() => void query.fetchNextPage()}
                        >
                            {query.isFetchingNextPage ? 'Loading…' : 'Load more projects'}
                        </button>
                    </p>
                )}
            </Block>
        </section>
    )
}

function FirstProject() {
    return (
        <div className="empty">
            <span className="empty__line" aria-hidden="true">
                <GateIcon state="open" />
            </span>
            <h2 className="h">Create your first project</h2>
            <p className="text-ink-soft">
                A project holds its places and the actions people press. Create one in Projects, or import a
                template.
            </p>
            <Link to="/projects" className="btn btn--main">
                Open Projects
            </Link>
        </div>
    )
}

function LaneView({ lane, now }: { lane: Lane; now: number }) {
    const label = lane.places.map((place) => place.name).join(', ')

    return (
        <div className="overview-lane">
            <section
                className="overview-scroll"
                // biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, so the keyboard must reach it
                tabIndex={0}
                aria-label={`Releases in each environment: ${label}`}
            >
                <table
                    className="ledger overview-map"
                    style={{ '--places': lane.places.length } as CSSProperties}
                >
                    <thead>
                        <tr>
                            <th scope="col">
                                <span className="sr">Project</span>
                            </th>
                            {lane.places.map((place) => (
                                <th key={place.id} scope="col">
                                    <span className="overview-place field" data-place={colorOf(place.color)}>
                                        {place.protected && <ShieldIcon />}
                                        {place.name}
                                        {place.protected && <span className="sr">, protected</span>}
                                    </span>
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {lane.projects.map((project) => (
                            <tr key={project.id}>
                                <th scope="row">
                                    <Link
                                        to="/projects/$project/releases"
                                        params={{ project: project.slug }}
                                        className="rows__name"
                                    >
                                        {project.name}
                                    </Link>
                                </th>
                                {project.environments.map((place) => (
                                    <Cell key={place.id} project={project} place={place} now={now} />
                                ))}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </section>
        </div>
    )
}

function Cell({ project, place, now }: { project: OverviewProject; place: OverviewPlace; now: number }) {
    const last = place.lastSucceeded
    const tag = last?.release.tag ?? last?.release.version
    const newest = place.newest && place.newest.id !== last?.run.id ? place.newest : null
    const about = last && (
        <>
            <span className="overview-cell__line">
                <StatusStamp run="succeeded" bare />
                <span className="overview-cell__tag">{tag ?? 'Release not kept'}</span>
            </span>
            <span className="overview-cell__meta">
                {ageText(last.run.finishedAt, now)} · run #{last.run.number}
            </span>
        </>
    )

    return (
        <td data-label={place.name} data-place={colorOf(place.color)} className="overview-cell">
            <div className="overview-cell__body">
                {last ? (
                    tag ? (
                        <Link
                            to="/projects/$project/releases/$releaseId"
                            params={{ project: project.slug, releaseId: last.release.id }}
                            className="overview-cell__link"
                        >
                            {about}
                        </Link>
                    ) : (
                        <div className="overview-cell__not-kept">{about}</div>
                    )
                ) : (
                    <span className="overview-cell__none">{place.newest ? 'Nothing here yet' : '—'}</span>
                )}
                {newest && (
                    <Link
                        to="/projects/$project/runs/$number"
                        params={{ project: project.slug, number: String(newest.number) }}
                        className="overview-cell__run"
                    >
                        <StatusStamp run={newest.status} />
                        <span> · run #{newest.number}</span>
                    </Link>
                )}
            </div>
        </td>
    )
}
