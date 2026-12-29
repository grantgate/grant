// SPDX-License-Identifier: Apache-2.0
// The audit log, for the organization and for one project: who changed what, when and from where, newest
// first. Each row is one sentence with its time, and its details open below it.

import { Button, GateIcon, SearchIcon } from '@grantgate/ui'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { Link, useNavigate, useSearch } from '@tanstack/react-router'
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError, isRefused, type Me } from '../api.ts'
import { AUDIT_GROUPS, AuditSentence, actionLabelKey, actorText } from '../audit-words.tsx'
import { OrgGate, type PinnedOrganization, useAskAgainOnError } from '../org-gate.tsx'
import { ErrorNote } from '../ui.tsx'
import { AuditDetails } from './audit-details.tsx'
import { type AuditSearch, auditQueryKey, filterOf, readProjectAuditSearch } from './audit-search.ts'
import { DayPick, LAST_DAY } from './day-pick.tsx'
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
            {(me, organization) => <OrganizationAuditList me={me} organization={organization} />}
        </OrgGate>
    )
}

function OrganizationAuditList({ me, organization }: { me: Me; organization: PinnedOrganization }) {
    const { t } = useTranslation('audit')
    const search = useSearch({ from: '/audit' })
    const navigate = useNavigate({ from: '/audit' })

    return (
        <AuditList
            title={t('title')}
            me={me}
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
            {(me, organization) => (
                <ProjectAuditList
                    key={project}
                    project={project}
                    title={title}
                    me={me}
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
    me,
    organization,
    onName
}: {
    project: string
    title: string
    me: Me
    organization: PinnedOrganization
    onName: (named: { project: string; name: string }) => void
}) {
    const search = useSearch({
        from: '/projects/$project/audit',
        select: readProjectAuditSearch
    })
    const navigate = useNavigate({ from: '/projects/$project/audit' })

    return (
        <AuditList
            title={title}
            me={me}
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
    me: Me
    organization: PinnedOrganization
    search: AuditSearch
    onSearch: (next: AuditSearch) => void
    /** On a project's page, the project it is for. */
    projectSlug?: string
    onName?: (named: { project: string; name: string }) => void
}

function AuditList({ title, me, organization, search, onSearch, projectSlug, onName }: ListProps) {
    const { t } = useTranslation('audit')
    const { t: common } = useTranslation()
    const { id: org, client, stopped } = organization
    const filter = useMemo(() => filterOf(search, projectSlug), [search, projectSlug])
    const projects = useQuery({
        queryKey: ['projects', org],
        queryFn: client.projects,
        enabled: !stopped
    })
    const canListPeople = me.permissions.includes('org.manage')
    const members = useQuery({
        queryKey: ['members', org, organization.viewer],
        queryFn: () => client.members(),
        enabled: !stopped && canListPeople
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
    useAskAgainOnError(members.error)

    const found = projectSlug
        ? projects.data?.find((each) => each.slug === projectSlug || each.id === projectSlug.toLowerCase())
        : undefined
    useEffect(() => {
        if (found && onName) onName({ project: projectSlug as string, name: found.name })
    }, [found, projectSlug, onName])

    const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
    const items = audit.data?.pages.flatMap((page) => page.items) ?? []
    const narrowed = Object.keys(search).length > 0
    const chosenCount = Object.keys(search).length
    const set = (key: keyof AuditSearch, value: string) => {
        const next: AuditSearch = { ...search }

        if (value) next[key] = value
        else delete next[key]
        onSearch(next)
    }
    const people = canListPeople
        ? (members.data?.items ?? []).map((member) => [`user:${member.userId}`, member.name || member.email])
        : []
    const foundActor = items
        .map((each) => each.actor)
        .find((actor) => `${actor.type}:${actor.id}` === search.who || actor.id === search.who)
    const whoLabel = foundActor ? actorText(foundActor, t) : (search.who ?? '')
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
    // Both of these take what was pressed off the page while the list is read again: the keyboard goes to
    // the filter that shows what was done (WCAG 2.4.3).
    const filters = useRef<HTMLElement>(null)
    const who = useRef<HTMLSelectElement>(null)
    const reset = () => {
        onSearch({})
        filters.current?.querySelector('select')?.focus()
    }

    return (
        <>
            <h1 className="title">{title}</h1>
            {narrowed && (
                <p className="text-sm md:hidden">
                    {t('filters.count', { count: chosenCount })} ·{' '}
                    <button type="button" className="underline" onClick={reset}>
                        {t('clearFilters')}
                    </button>
                </p>
            )}
            <search ref={filters} className="bar bar--scroll" aria-label={t('filters.label')}>
                {!projectSlug && (
                    <label className="pick">
                        <span className="text-ink-soft">{t('filters.project')}</span>
                        <select
                            value={search.project ?? ''}
                            onChange={(event) => set('project', event.target.value)}
                        >
                            <option value="">{t('filters.anyProject')}</option>
                            {(projects.data ?? []).map((each) => (
                                <option key={each.id} value={each.slug}>
                                    {each.name}
                                </option>
                            ))}
                            {search.project &&
                                !(projects.data ?? []).some((each) => each.slug === search.project) && (
                                    <option value={search.project}>{search.project}</option>
                                )}
                        </select>
                    </label>
                )}
                <label className="pick">
                    <span className="text-ink-soft">{t('filters.action')}</span>
                    <select
                        value={search.action ?? ''}
                        onChange={(event) => set('action', event.target.value)}
                    >
                        <option value="">{t('filters.anyAction')}</option>
                        {AUDIT_GROUPS.map((group) => (
                            <optgroup key={group.key} label={t(`groups.${group.key}`)}>
                                {group.actions.map((action) => (
                                    <option key={action} value={action}>
                                        {t(actionLabelKey(action))}
                                    </option>
                                ))}
                            </optgroup>
                        ))}
                        {search.action &&
                            !AUDIT_GROUPS.some((group) =>
                                (group.actions as readonly string[]).includes(search.action as string)
                            ) && <option value={search.action}>{search.action}</option>}
                    </select>
                </label>
                <label className="pick">
                    <span className="text-ink-soft">{t('filters.who')}</span>
                    <select
                        ref={who}
                        value={search.who ?? ''}
                        onChange={(event) => set('who', event.target.value)}
                    >
                        <option value="">{t('filters.anyone')}</option>
                        {people.map(([value, label]) => (
                            <option key={value} value={value}>
                                {label}
                            </option>
                        ))}
                        {search.who && !people.some(([value]) => value === search.who) && (
                            <option value={search.who}>{whoLabel || search.who}</option>
                        )}
                    </select>
                </label>
                <div className="flex gap-2">
                    <DayPick
                        label={t('filters.from')}
                        value={search.from ?? ''}
                        max={search.to}
                        onPick={(from) => set('from', from)}
                    />
                    <DayPick
                        label={t('filters.to')}
                        value={search.to ?? ''}
                        min={search.from}
                        max={LAST_DAY}
                        onPick={(to) => set('to', to)}
                    />
                </div>
            </search>
            {/* What the selects are filled from, where it could not be read: said once, and read again. */}
            {!projects.data && (
                <ErrorNote error={projects.error}>
                    <p>{t('filters.projectFailed')}</p>
                    {!isRefused(projects.error) && (
                        <p>
                            <button
                                type="button"
                                className="btn btn--s"
                                onClick={() => void projects.refetch()}
                            >
                                {t('readAgain')}
                            </button>
                        </p>
                    )}
                </ErrorNote>
            )}
            {!members.data && (
                <ErrorNote error={members.error}>
                    <p>{t('filters.memberFailed')}</p>
                    {!isRefused(members.error) && (
                        <p>
                            <button
                                type="button"
                                className="btn btn--s"
                                onClick={() => void members.refetch()}
                            >
                                {t('readAgain')}
                            </button>
                        </p>
                    )}
                </ErrorNote>
            )}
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
                                        <AuditSentence
                                            item={item}
                                            onActor={(actor) => {
                                                set('who', `${actor.type}:${actor.id}`)
                                                who.current?.focus()
                                            }}
                                        />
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
