// SPDX-License-Identifier: Apache-2.0
// A release's newest runs (05 §6). They are read again while one is under way or after a read that
// failed, and never while the tab is hidden.

import { type ColorToken, type RunStatus, TERMINAL_RUN_STATUSES } from '@grantgate/config-model'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useParams } from '@tanstack/react-router'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError, isRefused, type ListedRun, type ReleaseActions, retryUnlessRefused } from '../api.ts'
import { isLive, useLiveState } from '../live-state.ts'
import { type PinnedOrganization, useAskAgainOnError } from '../org-gate.tsx'
import { PlaceFlag } from '../place-flag.tsx'
import { StatusStamp } from '../status.tsx'
import { ErrorNote } from '../ui.tsx'
import { otherBuild } from './release-shape.ts'
import { ageText, isWebUrl } from './shown.ts'

/** Runs are read this often while one is under way, and less while each waits for a person. */
export const READ_EVERY = 5_000
export const READ_WAITING = 15_000
/** While the server tells what changes (live.ts): for runs that nothing moves and nobody is asked about. */
export const READ_LIVE = 30_000

/** How often the ages are written again. */
const AGED_EVERY = 30_000

/** After "too many requests", a read waits as long as the server says. */
export const waitAsAsked = (error: Error | null) =>
    error instanceof ApiError && error.status === 429
        ? Math.max(READ_EVERY, (error.retryAfter ?? 60) * 1000)
        : false

/** Whether that wait is still on, when nothing is to read, the window's focus included. */
export const isWaiting = ({ error, errorUpdatedAt }: { error: Error | null; errorUpdatedAt: number }) => {
    const wait = waitAsAsked(error)

    return wait !== false && Date.now() - errorUpdatedAt < wait
}

export const tryAgain = (failures: number, error: Error) =>
    !(error instanceof ApiError && error.status === 429) && retryUnlessRefused(failures, error)

const FINISHED: readonly RunStatus[] = TERMINAL_RUN_STATUSES

/** How often the runs are read again: only while one of them is unfinished. */
export function pollEvery(runs: readonly { status: RunStatus }[]) {
    const open = runs.filter((run) => !FINISHED.includes(run.status))

    if (open.length === 0) return false
    // Told of changes, asking covers only what could not be told.
    if (isLive()) return open.every((run) => run.status === 'blocked') ? READ_LIVE : READ_WAITING

    return open.every((run) => run.status === 'awaiting_approval' || run.status === 'blocked')
        ? READ_WAITING
        : READ_EVERY
}

/**
 * When a list of pages is read again: as soon as its open rows ask, and after a read that failed. Each loaded
 * page is a request, so the wait grows with them: no more requests in a time than one page would make.
 */
export function pagedEvery(
    { error, data }: { error: Error | null; data?: { pages: unknown[] } },
    open: number | false
) {
    if (isRefused(error)) return false
    const every = open || (error !== null && READ_WAITING)

    return every && Math.max(waitAsAsked(error) || 0, every * (data?.pages.length ?? 1))
}

/** The time now, drawn again now and then so that "just now" does not stand still. */
export function useNow(every = AGED_EVERY) {
    const [now, setNow] = useState(() => Date.now())

    useEffect(() => {
        // At once too: after a slower pace, what is shown may be that much behind.
        setNow(Date.now())
        const timer = setInterval(() => setNow(Date.now()), every)

        return () => clearInterval(timer)
    }, [every])

    return now
}

/** The colour of each place, as the actions of this release said it: read from what is kept, not asked for. */
function usePlaces(key: unknown[]) {
    const queryClient = useQueryClient()
    const actions = useSyncExternalStore(
        (changed) => queryClient.getQueryCache().subscribe(changed),
        () => queryClient.getQueryData<ReleaseActions>(key)
    )

    return new Map(
        (actions?.places ?? []).flatMap(({ environment }) =>
            environment ? [[environment.id, environment] as const] : []
        )
    )
}

export function ReleaseRuns({
    releaseId,
    projectId,
    organization,
    now,
    build
}: {
    releaseId: string
    projectId: string
    organization: PinnedOrganization
    /** The page's clock. */
    now: number
    /** The release's build: a run of another is said to be of it. */
    build: number
}) {
    const { t } = useTranslation('operate')
    const { id: org, client, stopped } = organization
    // As the address has it, so that the link to a run reads like this page's.
    const { project } = useParams({ strict: false }) as { project?: string }
    /** After "too many requests" nothing reads before the wait is over, the focus and the network included. */
    const onReturn = (query: {
        state: { data?: { items: ListedRun[] }; error: Error | null; errorUpdatedAt: number }
    }) =>
        !isWaiting(query.state) &&
        // While runs are polled, coming back waits for the next turn too. After a refusal it is what reads
        // again: the session may have been signed in to since.
        (isRefused(query.state.error) || !pollEvery(query.state.data?.items ?? []))
    // Drawn again when the stream goes or comes: the pace of asking below is worked out anew.
    useLiveState()
    const { data, error, isPending } = useQuery({
        queryKey: ['release-runs', org, releaseId],
        queryFn: () => client.releaseRuns(projectId, releaseId),
        enabled: !stopped,
        staleTime: READ_EVERY,
        retry: tryAgain,
        refetchOnWindowFocus: onReturn,
        refetchOnReconnect: onReturn,
        // Skipped while the tab is hidden. A read that failed is tried again, or what it did not tell
        // would stay unknown.
        refetchInterval: (query) =>
            !isRefused(query.state.error) &&
            (waitAsAsked(query.state.error) ||
                pollEvery(query.state.data?.items ?? []) ||
                (query.state.error !== null && READ_WAITING))
    })
    useAskAgainOnError(error)
    const items = data?.items
    const places = usePlaces(['release-actions', org, organization.viewer, releaseId])

    // A run that started or ended changes what may be pressed: a lock, or a second run of this build.
    const queryClient = useQueryClient()
    const standing = items?.map((run) => `${run.id} ${run.status}`).join()
    const seen = useRef(standing)
    useEffect(() => {
        const before = seen.current
        seen.current = standing
        if (before === undefined || before === standing) return

        const actions = { queryKey: ['release-actions', org, organization.viewer, releaseId] }
        const state = queryClient.getQueryState(actions.queryKey)
        // A read on its way may have left before the change: it is dropped, and one is made after it.
        if (!state || !isWaiting(state)) {
            void queryClient.cancelQueries(actions).then(() => queryClient.invalidateQueries(actions))
        }
    }, [standing, queryClient, org, organization.viewer, releaseId])

    return (
        <section aria-label={t('releases.runsSection')} className="space-y-2">
            <h2 className="text-lg font-medium">{t('releases.itsRuns')}</h2>
            {isPending && !stopped && <p>{t('releases.loadingRuns')}</p>}
            <ErrorNote error={error} />
            {items?.length === 0 && <p className="text-sm">{t('releases.noRuns')}</p>}
            {items && items.length > 0 && (
                <ul className="divide-y divide-line border-t border-ink text-s">
                    {items.map((run) => (
                        // Two lines, and each wraps: a long name, place or age takes a line of its own
                        // rather than drawing over what is beside it.
                        <li key={run.id} className="space-y-1 py-3">
                            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                                <span className="min-w-0 wrap-anywhere font-medium">
                                    <Link
                                        to="/projects/$project/runs/$number"
                                        params={{ project: project ?? projectId, number: String(run.number) }}
                                        className="underline"
                                    >
                                        #{run.number}
                                    </Link>{' '}
                                    {run.action.label}
                                    {otherBuild(run, build) !== undefined &&
                                        t('releases.ofBuildAfterDot', { build: run.releaseRevision })}
                                </span>
                                {run.environment && (
                                    <RunPlace run={run} place={places.get(run.environment.id)} />
                                )}
                            </div>
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                                <StatusStamp run={run.status} />
                                <span className="ms-auto min-w-0 wrap-anywhere text-ink-soft">
                                    {run.requester.name ?? run.requester.id},{' '}
                                    <time dateTime={run.createdAt}>{ageText(run.createdAt, now)}</time>
                                    {run.external?.url && isWebUrl(run.external.url) && (
                                        <>
                                            {' · '}
                                            <a
                                                href={run.external.url}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                className="underline"
                                            >
                                                {t('releases.openRun', { number: run.number })}
                                            </a>
                                        </>
                                    )}
                                </span>
                            </div>
                        </li>
                    ))}
                </ul>
            )}
            {data?.nextCursor && (
                <p className="text-sm">{t('releases.newestRuns', { count: data.items.length })}</p>
            )}
        </section>
    )
}

function RunPlace({ run, place }: { run: ListedRun; place?: { color: ColorToken; protected: boolean } }) {
    const color = place?.color ?? 'gray'

    return (
        <span className="ms-auto min-w-0 wrap-anywhere">
            <PlaceFlag name={run.environment?.name ?? ''} color={color} protected={place?.protected} />
        </span>
    )
}
