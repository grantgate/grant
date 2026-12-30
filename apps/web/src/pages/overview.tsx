// SPDX-License-Identifier: Apache-2.0
// The overview (05 §4): what waits for the person first, what runs now, and the latest release that succeeded
// in each place of each project. It reads only the three overview routes, as the server decides who may act.

import { COLOR_TOKENS, type ColorToken } from '@grantgate/config-model'
import { GateIcon, ShieldIcon, Stamp } from '@grantgate/ui'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { type CSSProperties, type ReactNode, useMemo } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import {
    apiFor,
    isRefused,
    type OverviewNeed,
    type OverviewPlace,
    type OverviewProject,
    type OverviewRun
} from '../api.ts'
import { useLiveState } from '../live-state.ts'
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
    const { t } = useTranslation('operate')

    return (
        <OrgGate title={t('overview.title')} wide>
            {(me, organization) => <Dashboard viewer={me.user.id} organization={organization} />}
        </OrgGate>
    )
}

function Dashboard({ viewer, organization }: { viewer: string; organization: PinnedOrganization }) {
    const { t } = useTranslation('operate')
    const client = useMemo(() => apiFor(organization.id, viewer), [organization.id, viewer])

    return (
        <div className="overview" hidden={organization.someoneElse}>
            <Needs viewer={viewer} organization={organization} client={client} />
            <Running viewer={viewer} organization={organization} client={client} />
            <Projects viewer={viewer} organization={organization} client={client} />
            <p className="text-sm">
                <Link to="/organizations" className="underline">
                    {t('overview.organizationsAccount')}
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
    const { t } = useTranslation('operate')

    return (
        <>
            {query.isLoading && <Waiting label={label} />}
            {query.isPending && query.isPaused && (
                <p className="text-sm" role="status">
                    {t('overview.offline')}
                </p>
            )}
            {query.error && (
                <>
                    <ErrorNote error={query.error}>
                        {(stale ?? query.data !== undefined) && <p>{t('overview.stale')}</p>}
                        {note}
                    </ErrorNote>
                    {!isRefused(query.error) && (
                        <p>
                            <button
                                type="button"
                                className="btn btn--s"
                                onClick={() => void (retry ? retry() : query.refetch())}
                            >
                                {t('overview.readAgain')}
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
    const { t } = useTranslation('operate')
    const { id: org, stopped } = organization
    // Drawn again when the stream goes or comes: the pace of asking below is worked out anew.
    useLiveState()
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
                    {t('overview.needsTitle')}
                </h2>
            </div>
            <Block query={query} label={t('overview.loadingNeeds')}>
                {query.data && items.length === 0 && !query.data.more && (
                    <p className="text-ink-soft">{t('overview.caughtUp')}</p>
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
                {query.data?.more && <p className="text-sm text-ink-soft">{t('overview.needsCut')}</p>}
            </Block>
        </section>
    )
}

function Need({ item, now }: { item: OverviewNeed; now: number }) {
    const { t } = useTranslation('operate')
    const { t: common } = useTranslation()
    if (item.kind === 'config_approval') {
        return (
            <li>
                <Stamp tone="wait" glyph="wait">
                    {common('status.run.awaiting_approval')}
                </Stamp>
                <div className="rows__main">
                    <p className="rows__name">{t('overview.configTitle')}</p>
                    <p className="text-sm text-ink-soft">
                        <Trans
                            ns="operate"
                            i18nKey={item.submittedBy ? 'overview.configDetailBy' : 'overview.configDetail'}
                            values={{
                                project: <>{item.project.name}</>,
                                ...(item.submittedBy && { sender: <>{nameOf(item.submittedBy)}</> }),
                                age: when(item.since, now)
                            }}
                        />
                    </p>
                </div>
                <Link
                    to="/projects/$project"
                    params={{ project: item.project.slug }}
                    className="btn btn--s btn--main"
                    aria-label={t('overview.configReview', { project: item.project.name })}
                >
                    {t('overview.review')}
                </Link>
            </li>
        )
    }

    const { run } = item
    const tag = run.release.tag ?? run.release.version ?? t('overview.releaseNotKept')
    const main = item.kind === 'approval'
    const title =
        item.kind === 'approval'
            ? t('overview.approvalTitle', { action: run.action.label })
            : item.kind === 'hand_work'
              ? t('overview.handTitle', { action: run.action.label })
              : item.kind === 'failed'
                ? t('overview.failedTitle', {
                      number: run.number,
                      action: run.action.label,
                      status: runStatusWord(run.status).toLowerCase()
                  })
                : t('overview.stalledTitle', { number: run.number, action: run.action.label })
    const detail = {
        approval: run.environment ? 'overview.approvalDetailPlace' : 'overview.approvalDetail',
        hand_work: run.environment ? 'overview.handDetailPlace' : 'overview.handDetail',
        failed: run.environment ? 'overview.failedDetailPlace' : 'overview.failedDetail',
        stalled: run.environment ? 'overview.stalledDetailPlace' : 'overview.stalledDetail'
    } as const

    return (
        <li>
            {item.kind === 'stalled' ? (
                <Stamp tone="quiet" glyph="queue">
                    {t('overview.noUpdates')}
                </Stamp>
            ) : (
                <StatusStamp run={run.status} />
            )}
            <div className="rows__main">
                <p className="rows__name">{title}</p>
                <p className="text-sm text-ink-soft">
                    <Trans
                        ns="operate"
                        i18nKey={detail[item.kind]}
                        values={{
                            project: <>{run.project.name}</>,
                            tag: <>{tag}</>,
                            ...(run.environment && { place: <>{run.environment.name}</> }),
                            requester: <>{nameOf(run.requester)}</>,
                            number: run.number,
                            age: when(item.since, now)
                        }}
                    />
                </p>
            </div>
            <Link
                to="/projects/$project/runs/$number"
                params={{ project: run.project.slug, number: String(run.number) }}
                className={`btn btn--s${main ? ' btn--main' : ''}`}
                aria-label={t(main ? 'overview.reviewRun' : 'overview.openRunLabel', {
                    number: run.number,
                    project: run.project.name
                })}
            >
                {t(main ? 'overview.review' : 'overview.openRun')}
            </Link>
        </li>
    )
}

function Running({ viewer, organization, client }: BlockProps) {
    const { t } = useTranslation('operate')
    const { id: org, stopped } = organization
    // Drawn again when the stream goes or comes: the pace of asking below is worked out anew.
    useLiveState()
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
                    {t('overview.runningTitle')}
                </h2>
            </div>
            <Block query={query} label={t('overview.loadingRunning')}>
                {query.data && items.length === 0 && (
                    <p className="text-ink-soft">{t('overview.runningNone')}</p>
                )}
                {items.length > 0 && (
                    <ul className="rows overview-rows">
                        {items.map((run) => (
                            <RunRow key={run.id} run={run} now={now} />
                        ))}
                    </ul>
                )}
                {query.data?.more && <p className="text-sm text-ink-soft">{t('overview.runningCut')}</p>}
            </Block>
        </section>
    )
}

function RunRow({ run, now }: { run: OverviewRun; now: number }) {
    const { t } = useTranslation('operate')
    const tag = run.release.tag ?? run.release.version ?? t('overview.releaseNotKept')
    const elapsed =
        run.startedAt !== null
            ? durationText(Math.max(1000, now - Date.parse(run.startedAt)), true)
            : t('overview.notStarted')

    return (
        <li>
            <StatusStamp run={run.status} />
            <div className="rows__main">
                <Link
                    to="/projects/$project/runs/$number"
                    params={{ project: run.project.slug, number: String(run.number) }}
                    className="rows__name"
                >
                    {t('overview.runName', { number: run.number, action: run.action.label })}
                </Link>
                <p className="text-sm text-ink-soft">
                    <Trans
                        ns="operate"
                        i18nKey={run.environment ? 'overview.runningDetailPlace' : 'overview.runningDetail'}
                        values={{
                            project: <>{run.project.name}</>,
                            tag: <>{tag}</>,
                            ...(run.environment && { place: <>{run.environment.name}</> }),
                            requester: <>{nameOf(run.requester)}</>,
                            age: when(run.createdAt, now)
                        }}
                    />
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
    const { t } = useTranslation('operate')
    const { t: common } = useTranslation()
    const { id: org, stopped } = organization
    // Drawn again when the stream goes or comes: the pace of asking below is worked out anew.
    useLiveState()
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
                    {t('overview.whereTitle')}
                </h2>
                <p className="text-sm text-ink-soft">{t('overview.whereCaption')}</p>
            </div>
            <Block
                query={query}
                label={t('overview.loadingProjects')}
                stale={query.isRefetchError}
                note={query.isFetchNextPageError && <p>{t('overview.projectsRest')}</p>}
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
                                    <span className="rows__under">{t('overview.noEnvironments')}</span>
                                </div>
                                <Link
                                    to="/projects/$project"
                                    params={{ project: project.slug }}
                                    className="btn btn--s"
                                >
                                    {t('overview.configure')}
                                </Link>
                            </li>
                        ))}
                    </ul>
                )}
                {query.hasNextPage && (
                    <p className="flex flex-wrap items-center gap-3 text-sm">
                        <span className="text-ink-soft">{t('overview.moreProjects')}</span>
                        <button
                            type="button"
                            className="btn btn--s"
                            disabled={query.isFetchingNextPage}
                            onClick={() => void query.fetchNextPage()}
                        >
                            {query.isFetchingNextPage
                                ? common('loading.generic')
                                : t('overview.loadMoreProjects')}
                        </button>
                    </p>
                )}
            </Block>
        </section>
    )
}

function FirstProject() {
    const { t } = useTranslation('operate')

    return (
        <div className="empty">
            <span className="empty__line" aria-hidden="true">
                <GateIcon state="open" />
            </span>
            <h2 className="h">{t('overview.firstProject')}</h2>
            <p className="text-ink-soft">{t('overview.firstProjectHelp')}</p>
            <Link to="/projects" className="btn btn--main">
                {t('overview.openProjects')}
            </Link>
        </div>
    )
}

function LaneView({ lane, now }: { lane: Lane; now: number }) {
    const { t } = useTranslation('operate')
    const label = lane.places.map((place) => place.name).join(', ')

    return (
        <div className="overview-lane">
            <section
                className="overview-scroll"
                // biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, so the keyboard must reach it
                tabIndex={0}
                aria-label={t('overview.laneLabel', { places: label })}
            >
                <table
                    className="ledger overview-map"
                    style={{ '--places': lane.places.length } as CSSProperties}
                >
                    <thead>
                        <tr>
                            <th scope="col">
                                <span className="sr">{t('overview.project')}</span>
                            </th>
                            {lane.places.map((place) => (
                                <th key={place.id} scope="col">
                                    <span className="overview-place field" data-place={colorOf(place.color)}>
                                        {place.protected && <ShieldIcon />}
                                        {place.name}
                                        {place.protected && (
                                            <span className="sr">{t('overview.protected')}</span>
                                        )}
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
    const { t } = useTranslation('operate')
    const last = place.lastSucceeded
    const tag = last?.release.tag ?? last?.release.version
    const newest = place.newest && place.newest.id !== last?.run.id ? place.newest : null
    const about = last && (
        <>
            <span className="overview-cell__line">
                <StatusStamp run="succeeded" bare />
                <span className="overview-cell__tag">{tag ?? t('overview.releaseNotKept')}</span>
            </span>
            <span className="overview-cell__meta">
                {t('overview.lastRun', { age: ageText(last.run.finishedAt, now), number: last.run.number })}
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
                    <span className="overview-cell__none">
                        {place.newest ? t('overview.nothingHere') : '—'}
                    </span>
                )}
                {newest && (
                    <Link
                        to="/projects/$project/runs/$number"
                        params={{ project: project.slug, number: String(newest.number) }}
                        className="overview-cell__run"
                    >
                        <Trans
                            ns="operate"
                            i18nKey="overview.newestRun"
                            values={{ status: <StatusStamp run={newest.status} />, number: newest.number }}
                        />
                    </Link>
                )}
            </div>
        </td>
    )
}
