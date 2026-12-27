// SPDX-License-Identifier: Apache-2.0
// A release's newest runs (05 §6). They are read again while one is under way or after a read that
// failed, and never while the tab is hidden.

import { type RunStatus, TERMINAL_RUN_STATUSES } from '@grantgate/config-model'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { ApiError, isRefused, type ListedRun, retryUnlessRefused } from '../api.ts'
import { type PinnedOrganization, useAskAgainOnError } from '../org-gate.tsx'
import { ErrorNote } from '../ui.tsx'
import { ageText, isWebUrl } from './shown.ts'

/** Runs are read this often while one is under way, and less while each waits for a person. */
export const READ_EVERY = 5_000
export const READ_WAITING = 15_000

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
function pollEvery(runs: ListedRun[]) {
    const open = runs.filter((run) => !FINISHED.includes(run.status))

    if (open.length === 0) return false

    return open.every((run) => run.status === 'awaiting_approval' || run.status === 'blocked')
        ? READ_WAITING
        : READ_EVERY
}

const sentence = (status: RunStatus) => {
    const words = status.replaceAll('_', ' ')

    return words.charAt(0).toUpperCase() + words.slice(1)
}

/** The time now, drawn again now and then so that "just now" does not stand still. */
export function useNow() {
    const [now, setNow] = useState(() => Date.now())

    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), AGED_EVERY)

        return () => clearInterval(timer)
    }, [])

    return now
}

export function ReleaseRuns({
    releaseId,
    projectId,
    organization,
    now
}: {
    releaseId: string
    projectId: string
    organization: PinnedOrganization
    /** The page's clock. */
    now: number
}) {
    const { id: org, client, stopped } = organization
    /** After "too many requests" nothing reads before the wait is over, the focus and the network included. */
    const onReturn = (query: {
        state: { data?: { items: ListedRun[] }; error: Error | null; errorUpdatedAt: number }
    }) =>
        !isWaiting(query.state) &&
        // While runs are polled, coming back waits for the next turn too. After a refusal it is what reads
        // again: the session may have been signed in to since.
        (isRefused(query.state.error) || !pollEvery(query.state.data?.items ?? []))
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
        <section aria-label="Runs for this release" className="space-y-2">
            <h3 className="text-lg font-semibold">Runs for this release</h3>
            {isPending && !stopped && <p>Loading runs…</p>}
            <ErrorNote error={error} />
            {items?.length === 0 && <p className="text-sm">No runs yet.</p>}
            {items && items.length > 0 && (
                <table className="w-full text-left text-sm">
                    <thead>
                        <tr>
                            <th className="py-1">Run</th>
                            <th>Action</th>
                            <th>Environment</th>
                            <th>Status</th>
                            <th>Requested by</th>
                            <th>Asked</th>
                            <th>Provider</th>
                        </tr>
                    </thead>
                    <tbody>
                        {items.map((run) => (
                            <tr key={run.id} className="border-t">
                                <td className="py-1">#{run.number}</td>
                                <td>{run.action.label}</td>
                                <td>{run.environment?.name ?? '—'}</td>
                                <td>{sentence(run.status)}</td>
                                <td>{run.requester.name ?? run.requester.id}</td>
                                <td>
                                    <time dateTime={run.createdAt}>{ageText(run.createdAt, now)}</time>
                                </td>
                                <td>
                                    {run.external?.url && isWebUrl(run.external.url) ? (
                                        <a
                                            href={run.external.url}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="underline"
                                        >
                                            Open #{run.number}
                                        </a>
                                    ) : (
                                        '—'
                                    )}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
            {data?.nextCursor && (
                <p className="text-sm">Only the newest {data.items.length} runs are shown.</p>
            )}
        </section>
    )
}
