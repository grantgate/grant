// SPDX-License-Identifier: Apache-2.0

import { Button } from '@grantgate/ui'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError, apiFor, isRefused } from '../api.ts'
import { HelpButton } from '../help-button.tsx'
import { type PinnedOrganization, useAskAgainWhenRefused } from '../org-gate.tsx'
import { useProjectPermissions } from '../project-access.ts'
import { ErrorNote } from '../ui.tsx'
import { Printed } from './printed.tsx'
import { timeText } from './shown.ts'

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
    const { t } = useTranslation('settings')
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
        <section aria-label={t('history.aria')} className="space-y-2" data-help="revision.history">
            <div className="helphead">
                <Button
                    size="s"
                    aria-expanded={expanded}
                    onClick={() => {
                        setExpanded(!expanded)
                        select(null)
                    }}
                >
                    {expanded ? t('history.hide') : t('history.show')}
                </Button>
                <HelpButton topic="revision.history" name={t('history.aria')} />
            </div>
            {expanded && (
                <>
                    {history.isPending && <p>{t('history.loading')}</p>}
                    <ErrorNote
                        error={
                            history.error instanceof ApiError &&
                            history.error.code === 'config.history_unavailable'
                                ? new Error(
                                      history.isFetchNextPageError
                                          ? t('history.couldNotLoadOlder')
                                          : t('history.couldNotLoad')
                                  )
                                : history.error
                        }
                    />
                    {/* A refusal stands: what it says is the answer. Anything else may pass when asked again. */}
                    {history.isError && !history.isFetchNextPageError && !refused && (
                        <Button size="s" onClick={() => void history.refetch()}>
                            {t('history.retry')}
                        </Button>
                    )}
                    {items?.length === 0 && <p>{t('history.none')}</p>}
                    <ul className="revs">
                        {items?.map((item) => (
                            <li key={item.revisionId} data-live={item.status === 'published' || undefined}>
                                {canOpen && (
                                    <button
                                        type="button"
                                        className="underline"
                                        onClick={() => select(item.revisionId)}
                                    >
                                        {t('history.view', { number: item.number })}
                                    </button>
                                )}
                                {canOpen && ' — '}
                                {item.status === 'published'
                                    ? t('history.published')
                                    : t('history.superseded')}{' '}
                                {t('history.revision', { number: item.number })}
                                {item.publishedAt && ` · ${timeText(item.publishedAt)}`}
                            </li>
                        ))}
                    </ul>
                    {/* Older revisions that did not load are asked for again through this same button. */}
                    {!refused && history.hasNextPage && (
                        <Button
                            size="s"
                            disabled={history.isFetching}
                            onClick={() => void history.fetchNextPage()}
                        >
                            {t('history.older')}
                        </Button>
                    )}
                    {!refused && canOpen && selected && (
                        <section aria-label={t('history.documentAria')} className="space-y-2">
                            <h2 tabIndex={-1} ref={heading} className="h">
                                {document.data && !document.error
                                    ? t('history.document', { number: document.data.number })
                                    : t('history.documentPlain')}
                            </h2>
                            {document.isPending && <p role="status">{t('history.loadingDocument')}</p>}
                            <ErrorNote error={document.error} />
                            {document.isError && !isRefused(document.error) && (
                                <Button size="s" onClick={() => void document.refetch()}>
                                    {t('history.retryDocument')}
                                </Button>
                            )}
                            {/* Kept on screen while it is asked for again; hidden as soon as that is refused. */}
                            {document.data && !document.error && !document.isPending && (
                                <Printed document={document.data.document} />
                            )}
                        </section>
                    )}
                </>
            )}
        </section>
    )
}
