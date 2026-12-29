// SPDX-License-Identifier: Apache-2.0
// The audit log, for the organization and for one project: who changed what, when and from where, newest
// first. Each row is one sentence with its time, and its details open below it.

import { Button, GateIcon, SearchIcon } from '@grantgate/ui'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { Link, useNavigate, useSearch } from '@tanstack/react-router'
import { Fragment, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError, isRefused } from '../api.ts'
import { AuditSentence } from '../audit-words.tsx'
import { OrgGate, type PinnedOrganization, useAskAgainOnError } from '../org-gate.tsx'
import { ErrorNote } from '../ui.tsx'
import { AuditDetails } from './audit-details.tsx'
import { type AuditSearch, auditQueryKey, filterOf } from './audit-search.ts'
import { isWaiting, tryAgain } from './release-runs.tsx'
import { Waiting } from './releases.tsx'
import { dayText, timeText } from './shown.ts'

export function AuditPage({ project }: { project?: string }) {
    return project ? <ProjectAudit project={project} /> : <OrganizationAudit />
}

function OrganizationAudit() {
    const { t } = useTranslation('audit')

    return (
        <OrgGate title={t('title')} wide ownHeading>
            {(_me, organization) => <OrganizationAuditList organization={organization} />}
        </OrgGate>
    )
}

function OrganizationAuditList({ organization }: { organization: PinnedOrganization }) {
    const { t } = useTranslation('audit')
    const search = useSearch({ from: '/audit' })
    const navigate = useNavigate({ from: '/audit' })

    return (
        <AuditList
            title={t('title')}
            organization={organization}
            search={search}
            onSearch={(next) => void navigate({ search: next, replace: true })}
        />
    )
}

function ProjectAudit({ project }: { project: string }) {
    const { t } = useTranslation('audit')
    const [named, setNamed] = useState<{ project: string; name: string }>()
    const title = named?.project === project ? t('titleOf', { project: named.name }) : t('title')

    return (
        <OrgGate title={title} wide ownHeading>
            {(_me, organization) => (
                <ProjectAuditList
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

function ProjectAuditList({
    project,
    title,
    organization,
    onName
}: {
    project: string
    title: string
    organization: PinnedOrganization
    onName: (named: { project: string; name: string }) => void
}) {
    const search = useSearch({ from: '/projects/$project/audit' })
    const navigate = useNavigate({ from: '/projects/$project/audit' })

    return (
        <AuditList
            title={title}
            projectSlug={project}
            organization={organization}
            search={search}
            onSearch={(next) => void navigate({ search: next, replace: true })}
            onName={onName}
        />
    )
}

type ListProps = {
    title: string
    organization: PinnedOrganization
    search: AuditSearch
    onSearch: (next: AuditSearch) => void
    /** On a project's page, the project it is for. */
    projectSlug?: string
    onName?: (named: { project: string; name: string }) => void
}

function AuditList({ title, organization, search, onSearch, projectSlug, onName }: ListProps) {
    const { t } = useTranslation('audit')
    const { t: common } = useTranslation()
    const { id: org, client, stopped } = organization
    const filter = useMemo(() => filterOf(search, projectSlug), [search, projectSlug])
    const projects = useQuery({
        queryKey: ['projects', org],
        queryFn: client.projects,
        enabled: !stopped
    })
    const audit = useInfiniteQuery({
        queryKey: auditQueryKey(organization.viewer, org, projectSlug, filter),
        queryFn: ({ pageParam }) => client.audit(filter, pageParam),
        initialPageParam: null as string | null,
        getNextPageParam: (page) => page.nextCursor,
        enabled: !stopped,
        gcTime: 0,
        retry: tryAgain,
        refetchOnWindowFocus: ({ state }) => !isWaiting(state),
        refetchOnReconnect: ({ state }) => !isWaiting(state)
    })
    useAskAgainOnError(audit.error)
    useAskAgainOnError(projects.error)

    const found = projectSlug
        ? projects.data?.find((each) => each.slug === projectSlug || each.id === projectSlug.toLowerCase())
        : undefined
    useEffect(() => {
        if (found && onName) onName({ project: projectSlug as string, name: found.name })
    }, [found, projectSlug, onName])

    const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
    const items = audit.data?.pages.flatMap((page) => page.items) ?? []
    const narrowed = Object.keys(search).length > 0
    const detailsId = (id: string) => `audit-details-${id}`
    const sentenceId = (id: string) => `audit-sentence-${id}`
    const toggle = (id: string) =>
        setOpen((was) => {
            const next = new Set(was)

            if (!next.delete(id)) next.add(id)

            return next
        })
    const badFilter = audit.error instanceof ApiError && audit.error.status === 422
    const refused = isRefused(audit.error)
    const reset = () => onSearch({})

    return (
        <>
            <h1 className="title">{title}</h1>
            {audit.isLoading && <Waiting label={t('loading')} />}
            {audit.isPending && audit.isPaused && (
                <p className="text-sm" role="status">
                    {t('offline')}
                </p>
            )}
            <ErrorNote error={audit.error}>
                {audit.isFetchNextPageError && <p>{t('olderNotShown')}</p>}
                {audit.isRefetchError && <p>{t('stale')}</p>}
            </ErrorNote>
            {audit.error && (badFilter || !refused || narrowed) && (
                <p>
                    {badFilter || refused ? (
                        <button type="button" className="btn btn--s" onClick={reset}>
                            {t('clearFilters')}
                        </button>
                    ) : (
                        <button
                            type="button"
                            className="btn btn--s"
                            onClick={() =>
                                audit.isFetchNextPageError ? void audit.fetchNextPage() : void audit.refetch()
                            }
                        >
                            {t('readAgain')}
                        </button>
                    )}
                </p>
            )}
            {audit.data && items.length === 0 && <AuditEmpty narrowed={narrowed} onClear={reset} />}
            {items.length > 0 && (
                <table className="ledger">
                    <thead>
                        <tr>
                            <th scope="col">{t('columns.time')}</th>
                            <th scope="col">{t('columns.what')}</th>
                            {!projectSlug && <th scope="col">{t('columns.project')}</th>}
                            <th scope="col" className="ledger__end">
                                {t('columns.details')}
                            </th>
                        </tr>
                    </thead>
                    <tbody>
                        {items.map((item) => (
                            <Fragment key={item.id}>
                                <tr>
                                    <td data-label={t('columns.time')} className="text-ink-soft">
                                        <time dateTime={item.at} title={timeText(item.at)}>
                                            {dayText(item.at)}
                                        </time>
                                    </td>
                                    <th scope="row" id={sentenceId(item.id)}>
                                        <AuditSentence item={item} />
                                    </th>
                                    {!projectSlug && (
                                        <td data-label={t('columns.project')}>
                                            {item.project ? (
                                                <Link
                                                    to="/projects/$project"
                                                    params={{ project: item.project.slug }}
                                                    className="underline"
                                                >
                                                    {item.project.name}
                                                </Link>
                                            ) : (
                                                <span className="text-ink-soft" title={t('noProject')}>
                                                    —
                                                </span>
                                            )}
                                        </td>
                                    )}
                                    <td className="ledger__end">
                                        <Button
                                            size="s"
                                            aria-expanded={open.has(item.id)}
                                            aria-controls={detailsId(item.id)}
                                            aria-describedby={sentenceId(item.id)}
                                            onClick={() => toggle(item.id)}
                                        >
                                            {t('details.button')}
                                        </Button>
                                    </td>
                                </tr>
                                {open.has(item.id) && (
                                    <tr className="audit__details">
                                        <td id={detailsId(item.id)} colSpan={projectSlug ? 3 : 4}>
                                            <AuditDetails item={item} />
                                        </td>
                                    </tr>
                                )}
                            </Fragment>
                        ))}
                    </tbody>
                </table>
            )}
            {audit.hasNextPage && (
                <p>
                    <button
                        type="button"
                        className="btn"
                        disabled={audit.isFetchingNextPage}
                        onClick={() => void audit.fetchNextPage()}
                    >
                        {audit.isFetchingNextPage ? common('loading.generic') : t('showOlder')}
                    </button>
                </p>
            )}
        </>
    )
}

function AuditEmpty({ narrowed, onClear }: { narrowed: boolean; onClear: () => void }) {
    const { t } = useTranslation('audit')

    return (
        <div className="empty">
            <span className="empty__line" aria-hidden="true">
                {narrowed ? <SearchIcon /> : <GateIcon state="open" />}
            </span>
            <h2 className="h">{narrowed ? t('emptyFiltered') : t('empty')}</h2>
            {narrowed && (
                <p>
                    <button type="button" className="btn" onClick={onClear}>
                        {t('clearFilters')}
                    </button>
                </p>
            )}
        </div>
    )
}
