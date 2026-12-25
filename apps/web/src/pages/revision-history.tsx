// SPDX-License-Identifier: Apache-2.0

import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { ApiError, apiFor, isRefused } from '../api.ts'
import { type PinnedOrganization, useAskAgainWhenRefused } from '../org-gate.tsx'
import { useProjectPermissions } from '../project-access.ts'
import { ErrorNote } from '../ui.tsx'

const revisionHistoryKey = (viewer: string, org: string, project: string) =>
    ['revision-history', viewer, org, project] as const

/**
 * Published history, read when it is opened. Only someone who may configure the project opens documents:
 * the server answers everyone else with a refusal, and what is published is already on the page.
 */
export function RevisionHistory({
    organization,
    project,
    viewer,
    publishedId
}: {
    organization: PinnedOrganization
    project: string
    /** Part of the query keys: another signed-in person never sees a document fetched for this one. */
    viewer: string
    publishedId: string | null
}) {
    const [expanded, setExpanded] = useState(false)
    const [selected, select] = useState<string | null>(null)
    const askAgainWhenRefused = useAskAgainWhenRefused()
    const scope = revisionHistoryKey(viewer, organization.id, project)
    const active = expanded && !organization.stopped
    const client = apiFor(organization.id, viewer)
    const heading = useRef<HTMLHeadingElement>(null)

    useEffect(() => {
        if (selected) heading.current?.focus()
    }, [selected])
    // A refusal that says the session changed reaches the gate through the query cache.
    const read = async <T,>(request: () => Promise<T>): Promise<T> => {
        try {
            return await request()
        } catch (caught) {
            if (!(caught instanceof ApiError && caught.code === 'auth.organization_changed')) {
                askAgainWhenRefused(caught)
            }
            throw caught
        }
    }
    const history = useInfiniteQuery({
        queryKey: [...scope, 'list', publishedId],
        gcTime: 0,
        queryFn: ({ pageParam }) => read(() => client.revisionHistory(project, pageParam)),
        initialPageParam: undefined as string | undefined,
        getNextPageParam: (page) => page.nextCursor ?? undefined,
        enabled: active
    })
    const refused = isRefused(history.error)
    // The page's own read of the roles, and the page says what it failed with.
    const access = useProjectPermissions(project, organization)
    // By the answer held: a read that failed since says nothing of the roles.
    const canOpen = access.permissions?.includes('project.configure') === true
    const document = useQuery({
        queryKey: [...scope, 'document', selected],
        // A refusal of the person's role has the roles read again.
        queryFn: () => read(() => client.revisionDocument(project, selected as string)),
        enabled: active && !refused && !!canOpen && selected !== null,
        // A document shown later is asked for again, so a permission removed meanwhile is honored.
        staleTime: 0,
        gcTime: 0
    })
    useEffect(() => {
        if (refused || !canOpen) select(null)
    }, [refused, canOpen])

    const items = refused ? undefined : history.data?.pages.flatMap((page) => page.items)

    return (
        <section aria-label="Revision history" className="space-y-2">
            <button
                type="button"
                className="underline"
                aria-expanded={expanded}
                onClick={() => {
                    setExpanded(!expanded)
                    select(null)
                }}
            >
                {expanded ? 'Hide revision history' : 'Show revision history'}
            </button>
            {expanded && (
                <>
                    {history.isPending && <p>Loading revision history…</p>}
                    <ErrorNote
                        error={
                            history.error instanceof ApiError &&
                            history.error.code === 'config.history_unavailable'
                                ? new Error(
                                      history.isFetchNextPageError
                                          ? 'Could not load older revisions. Choose Load older revisions to try again.'
                                          : 'Could not load configuration history. Choose Retry revision history to try again.'
                                  )
                                : history.error
                        }
                    />
                    {/* A refusal stands: what it says is the answer. Anything else may pass when asked again. */}
                    {history.isError && !history.isFetchNextPageError && !refused && (
                        <button type="button" className="underline" onClick={() => void history.refetch()}>
                            Retry revision history
                        </button>
                    )}
                    {items?.length === 0 && <p>No published revisions.</p>}
                    <ul className="space-y-1">
                        {items?.map((item) => (
                            <li key={item.revisionId}>
                                {canOpen && (
                                    <button
                                        type="button"
                                        className="underline"
                                        onClick={() => select(item.revisionId)}
                                    >
                                        View revision {item.number}
                                    </button>
                                )}
                                {canOpen && ' — '}
                                {item.status === 'published' ? 'Published' : 'Superseded'} revision{' '}
                                {item.number}
                                {item.publishedAt && ` · ${new Date(item.publishedAt).toLocaleString()}`}
                            </li>
                        ))}
                    </ul>
                    {/* Older revisions that did not load are asked for again through this same button. */}
                    {!refused && history.hasNextPage && (
                        <button
                            type="button"
                            className="underline"
                            disabled={history.isFetching}
                            onClick={() => void history.fetchNextPage()}
                        >
                            Load older revisions
                        </button>
                    )}
                    {!refused && canOpen && selected && (
                        <section aria-label="Revision document" className="space-y-2">
                            <h2 tabIndex={-1} ref={heading} className="font-medium">
                                {document.data && !document.error
                                    ? `Revision ${document.data.number} document`
                                    : 'Revision document'}
                            </h2>
                            {document.isPending && <p role="status">Loading revision document…</p>}
                            <ErrorNote error={document.error} />
                            {document.isError && !isRefused(document.error) && (
                                <button
                                    type="button"
                                    className="underline"
                                    onClick={() => void document.refetch()}
                                >
                                    Retry revision document
                                </button>
                            )}
                            {/* Kept on screen while it is asked for again; hidden as soon as that is refused. */}
                            {document.data && !document.error && !document.isPending && (
                                <pre className="overflow-auto rounded-md border p-3 text-sm">
                                    {JSON.stringify(document.data.document, null, 2)}
                                </pre>
                            )}
                        </section>
                    )}
                </>
            )}
        </section>
    )
}
