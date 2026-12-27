// SPDX-License-Identifier: Apache-2.0
// A project's releases (05 §5–6, 09 §13.4): the list, newest first and filtered in the URL so it can be
// shared, and one release with what may be run on it, its runs, its fields and what happened to it.

import { RELEASE_STATUSES, type ReleaseEventType, type ReleaseStatus } from '@grantgate/config-model'
import { GateIcon, SearchIcon, StatusStamp } from '@grantgate/ui'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { Link, Navigate, useNavigate, useParams, useRouterState, useSearch } from '@tanstack/react-router'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import {
    ApiError,
    isRefused,
    type ListedRelease,
    type Me,
    type PublishedConfig,
    type ReleaseEventView,
    type ReleaseFilter,
    type ReleaseView
} from '../api.ts'
import { OrgGate, type PinnedOrganization, useAskAgainOnError } from '../org-gate.tsx'
import { AccessNote } from '../project-access-note.tsx'
import { ErrorNote } from '../ui.tsx'
import { ArchivedNote } from './project-archive.tsx'
import { ActionPanel } from './release-actions.tsx'
import { Changes } from './release-changes.tsx'
import { CreatedNote } from './release-created.tsx'
import { type Created, typesTakingManual, useCreating } from './release-form.ts'
import { listEvery, placesOf } from './release-ran.ts'
import { Authors, Commit, RanCell } from './release-row.tsx'
import { isWaiting, READ_WAITING, ReleaseRuns, tryAgain, useNow, waitAsAsked } from './release-runs.tsx'
import { ageText, isWebUrl, timeText } from './shown.ts'

/** The list's filters as the URL holds them (05 §2.2). */
export interface ReleaseSearch {
    type?: string
    /** Statuses separated by commas, or `all`; ready and building when absent (05 §5.2). */
    status?: string
    q?: string
}

const DEFAULT_STATUSES: ReleaseStatus[] = ['ready', 'building']

/** As long a tag search as the server takes. */
const MAX_SEARCH = 255

/**
 * The filters the list understands, as the URL gives them. A status Grant does not know is kept and sent:
 * the server's answer says which statuses there are, where dropping it would list others without a word.
 */
export function readReleaseSearch(search: Record<string, unknown>): ReleaseSearch {
    const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : undefined)

    return {
        ...(text(search.type) && { type: text(search.type) }),
        ...(text(search.status) && { status: text(search.status) }),
        ...(text(search.q) && { q: text(search.q) })
    }
}

function filterOf(search: ReleaseSearch): ReleaseFilter {
    return {
        ...(search.type && { type: search.type }),
        ...(search.status !== 'all' && {
            status: search.status ? search.status.split(',') : DEFAULT_STATUSES
        }),
        ...(search.q && { q: search.q })
    }
}

/** What the page shows of a release type: its name, and the fields it defines. */
interface TypeInfo {
    name: string
    fields: Array<{ key: string; label: string; type: string; showOnList: boolean }>
}

/**
 * The release types of the published configuration, read loosely: only names and field labels, which the
 * page can do without. A published document passed every check, so this is what it says.
 */
export function releaseTypesOf(config: PublishedConfig | null | undefined): Map<string, TypeInfo> {
    const types = new Map<string, TypeInfo>()
    const list = (value: unknown): Record<string, unknown>[] =>
        Array.isArray(value)
            ? value.filter(
                  (item): item is Record<string, unknown> => item !== null && typeof item === 'object'
              )
            : []

    for (const type of list(config?.document.releaseTypes)) {
        if (typeof type.id === 'string') {
            types.set(type.id, {
                name: typeof type.name === 'string' ? type.name : type.id,
                fields: list(type.fields).flatMap((field) =>
                    typeof field.key === 'string'
                        ? [
                              {
                                  key: field.key,
                                  label: typeof field.label === 'string' ? field.label : field.key,
                                  type: typeof field.type === 'string' ? field.type : 'text',
                                  showOnList: field.showOnList === true
                              }
                          ]
                        : []
                )
            })
        }
    }

    return types
}

const STATUS_TEXT: Record<ReleaseStatus, string> = {
    building: 'Building',
    ready: 'Ready',
    failed: 'Build failed',
    superseded: 'Superseded',
    withdrawn: 'Withdrawn'
}

const EVENT_TEXT: Record<ReleaseEventType, string> = {
    announced: 'Announced',
    reannounced: 'Announced again with another build',
    enriched: 'Commits and authors read',
    failed: 'Build failed',
    superseded: 'Superseded by a newer release',
    restored: 'Restored: the release that superseded it left ready',
    withdrawn: 'Withdrawn',
    fields_updated: 'Fields updated',
    external_result: 'Deploy result reported, with no run to record it on'
}

/** Who or what an actor is, without ids that mean nothing to a reader. */
export function actorText(actor: string) {
    const [kind] = actor.split(':')
    const names: Record<string, string> = {
        token: 'a CI token',
        user: 'a person',
        connection: 'a connection',
        system: 'Grant'
    }

    return names[kind as string] ?? actor
}

/** A field's value as text, or a link for a URL field that is one. */
function FieldValue({ value, type }: { value: unknown; type: string }) {
    if (type === 'url' && typeof value === 'string' && isWebUrl(value)) {
        return (
            <a href={value} target="_blank" rel="noopener noreferrer" className="underline">
                {value}
            </a>
        )
    }

    return <>{typeof value === 'string' || typeof value === 'number' ? value : JSON.stringify(value)}</>
}

/** The project the URL names, as the organization's list has it, or why the list could not be read. */
function useListedProject(project: string, organization: PinnedOrganization) {
    const projects = useQuery({
        queryKey: ['projects', organization.id],
        queryFn: organization.client.projects,
        enabled: !organization.stopped
    })

    return {
        // The URL may hold the project's id, and ids compare without case.
        found: projects.data?.find((each) => each.slug === project || each.id === project.toLowerCase()),
        unread: projects.data === undefined,
        error: projects.error
    }
}

/** What is to be known of a project on each of its pages. */
export function ProjectNotes({
    project,
    organization,
    saysAccess = true,
    focusNote = false,
    onNoteFocused,
    onRestored
}: {
    project: string
    organization: PinnedOrganization
    /** Off on a page that says itself that the roles in the project could not be read. */
    saysAccess?: boolean
    /** This page has just archived the project. */
    focusNote?: boolean
    onNoteFocused?: () => void
    onRestored?: () => void
}) {
    const { found, unread, error } = useListedProject(project, organization)
    const [restored, setRestored] = useState(false)
    const toFocus = useRef(false)
    const said = useRef<HTMLParagraphElement>(null)
    const archived = found?.archived === true

    // The note and its button are gone: what says so takes the focus they held, that once.
    useEffect(() => {
        if (archived) setRestored(false)
        else if (restored && toFocus.current) {
            toFocus.current = false
            said.current?.focus()
        }
    }, [restored, archived])

    return (
        <>
            <ErrorNote error={error}>
                {unread && <p>So this page cannot say whether the project is archived.</p>}
            </ErrorNote>
            {found?.archived && (
                <ArchivedNote
                    key={found.id}
                    project={project}
                    id={found.id}
                    saysAccess={saysAccess}
                    organization={organization}
                    focus={focusNote}
                    onFocused={onNoteFocused}
                    onRestored={() => {
                        toFocus.current = true
                        setRestored(true)
                        onRestored?.()
                    }}
                />
            )}
            {restored && !archived && (
                <p ref={said} role="status" tabIndex={-1} className="text-sm">
                    The project is restored.
                </p>
            )}
        </>
    )
}

/** A project's name, and the project of the URL it was read for. */
interface Named {
    project: string
    name: string
}

/** The project's name as its published configuration has it. */
function publishedName(config: PublishedConfig | null | undefined) {
    const { name } = (config?.document.project ?? {}) as { name?: unknown }

    return typeof name === 'string' && name !== '' ? name : undefined
}

export function Releases() {
    const { project } = useParams({ from: '/projects/$project/releases' })
    // The list reads the name, since the URL may hold the project's id, as a link from chat does.
    const [named, setNamed] = useState<Named>()

    const title = named?.project === project ? `Releases of ${named.name}` : 'Releases'

    return (
        <OrgGate title={title} wide ownHeading>
            {(me, organization) => (
                <ReleaseList
                    key={project}
                    project={project}
                    title={title}
                    mayMakeTokens={me.permissions.includes('token.manage')}
                    organization={organization}
                    onName={setNamed}
                />
            )}
        </OrgGate>
    )
}

/** The list's pages as the query holds them. */
type Pages = { pages: Array<{ items: ListedRelease[] }> } | undefined
type ListState = { data: Pages; error: Error | null; errorUpdatedAt: number }

const listed = (data: Pages) => data?.pages.flatMap((page) => page.items) ?? []

function ReleaseList({
    project,
    title,
    mayMakeTokens,
    organization,
    onName
}: {
    project: string
    title: string
    mayMakeTokens: boolean
    organization: PinnedOrganization
    onName: (named: Named) => void
}) {
    const search = useSearch({ from: '/projects/$project/releases' })
    const navigate = useNavigate({ from: '/projects/$project/releases' })
    const { id: org, client, stopped } = organization
    const filter = filterOf(search)
    const config = useQuery({
        queryKey: ['config', org, project],
        queryFn: () => client.config(project),
        enabled: !stopped
    })
    /** A return to the tab or to the network reads at once, but not inside a wait the server asked for. */
    const onReturn = ({ state }: { state: ListState }) => !isWaiting(state)
    const releases = useInfiniteQuery({
        queryKey: ['releases', org, project, filter],
        queryFn: ({ pageParam }) => client.releases(project, filter, pageParam),
        initialPageParam: null as string | null,
        getNextPageParam: (page) => page.nextCursor,
        enabled: !stopped,
        retry: tryAgain,
        refetchOnWindowFocus: onReturn,
        refetchOnReconnect: onReturn,
        // While a listed release has an unfinished run, and after a read that failed. Rows already read
        // stay whatever becomes of the next read. Every loaded page is read again, a request each, so that
        // the list is one answer of the server's. So the wait grows with the pages: however much is loaded,
        // there is no more than one request in the time that one page would wait.
        refetchInterval: ({ state }) => {
            if (isRefused(state.error)) return false
            const every = listEvery(listed(state.data)) || (state.error !== null && READ_WAITING)

            return every && Math.max(waitAsAsked(state.error) || 0, every * (state.data?.pages.length ?? 1))
        }
    })
    useAskAgainOnError(releases.error)
    const [typed, setTyped] = useState(search.q ?? '')
    const archived = useListedProject(project, organization).found?.archived === true
    const creating = useCreating(project, organization)

    // The box shows the search applied: the URL can change under it (a link without one, back, forward).
    useEffect(() => {
        setTyped(search.q ?? '')
    }, [search.q])
    const name = publishedName(config.data)

    useEffect(() => {
        if (name) onName({ project, name })
    }, [name, project, onName])

    const types = releaseTypesOf(config.data)
    const items = listed(releases.data)
    const places = placesOf(config.data)
    // The type column says nothing when there is one type (05 §5.2), or one is chosen.
    // Releases of a type the configuration no longer has still need the column to be told apart.
    const listedTypes = new Set(items.map((release) => release.type))
    const showType =
        !search.type &&
        (types.size !== 1 || listedTypes.size > 1 || [...listedTypes].some((id) => !types.has(id)))
    const columns = items.length > 0 ? listColumns(types, items) : []
    const now = useNow()

    const set = (change: Partial<ReleaseSearch>) =>
        navigate({ search: (before) => readReleaseSearch({ ...before, ...change }), replace: true })
    const reset = () => void set({ type: '', status: '', q: '' })
    // Filters that the server refused are what can be changed. Any other refusal is not mended from here.
    const badFilter = releases.error instanceof ApiError && releases.error.status === 422
    const narrowed = Boolean(search.type || search.status || search.q)
    const find = (event: FormEvent) => {
        event.preventDefault()
        void set({ q: typed.trim() })
    }

    return (
        <>
            <div className="toolbar">
                <h1 className="title">{title}</h1>
                {creating.ready && creating.blocked === null && (
                    <Link to="/projects/$project/releases/new" params={{ project }} className="btn btn--main">
                        Create release
                    </Link>
                )}
            </div>
            <ProjectNotes project={project} organization={organization} saysAccess={false} />
            <form onSubmit={find} className="bar" aria-label="Filter releases">
                <label className="search">
                    <SearchIcon />
                    <span className="sr">Find a tag</span>
                    <input
                        type="search"
                        className="input"
                        value={typed}
                        onChange={(event) => setTyped(event.target.value)}
                        placeholder="Find a tag, such as v1.4"
                        maxLength={MAX_SEARCH}
                    />
                </label>
                <label className="pick">
                    <span className="text-ink-soft">Type</span>
                    <select
                        value={search.type ?? ''}
                        onChange={(event) => void set({ type: event.target.value })}
                    >
                        <option value="">All types</option>
                        {[...types].map(([id, type]) => (
                            <option key={id} value={id}>
                                {type.name}
                            </option>
                        ))}
                        {search.type && !types.has(search.type) && (
                            <option value={search.type}>{search.type}</option>
                        )}
                    </select>
                </label>
                <label className="pick">
                    <span className="text-ink-soft">Status</span>
                    <select
                        value={search.status ?? ''}
                        onChange={(event) => void set({ status: event.target.value })}
                    >
                        <option value="">Ready and building</option>
                        <option value="all">Any status</option>
                        {RELEASE_STATUSES.map((status) => (
                            <option key={status} value={status}>
                                {STATUS_TEXT[status]}
                            </option>
                        ))}
                        {/* Several statuses, or one Grant does not know, as the URL has them. */}
                        {search.status &&
                            search.status !== 'all' &&
                            !(RELEASE_STATUSES as readonly string[]).includes(search.status) && (
                                <option value={search.status}>{search.status.split(',').join(', ')}</option>
                            )}
                    </select>
                </label>
                <button type="submit" className="btn btn--quiet">
                    Find
                </button>
            </form>
            {/* Not where nothing is being read, as on a page that stopped. */}
            {releases.isLoading && <Waiting />}
            {releases.isPending && releases.isPaused && (
                <p className="text-sm" role="status">
                    This browser is offline. The list is read once it is back online.
                </p>
            )}
            <ErrorNote error={releases.error}>
                {releases.isFetchNextPageError && <p>So the older releases are not shown.</p>}
                {releases.isRefetchError && <p>So this list may be out of date.</p>}
            </ErrorNote>
            {releases.error && (badFilter ? narrowed : !isRefused(releases.error)) && (
                <p>
                    <button
                        type="button"
                        className="btn btn--s"
                        onClick={badFilter ? reset : () => void releases.refetch()}
                    >
                        {badFilter ? 'Reset filters' : 'Read again'}
                    </button>
                </p>
            )}
            {/* A project that is not there fails both: say it once. */}
            {!releases.error && <ErrorNote error={config.error} />}
            {/* Why there is no button to create one, where the roles could not be read. */}
            <AccessNote
                access={creating.access}
                unknown="So this page cannot say whether you may create releases."
                besides={releases.error ?? config.error}
            />
            {releases.data && items.length === 0 && (
                <NothingListed
                    search={search}
                    archived={archived}
                    mayMakeTokens={mayMakeTokens}
                    set={(change) => void set(change)}
                    reset={reset}
                />
            )}
            {items.length > 0 && (
                <table className="ledger ledger--go">
                    <thead>
                        <tr>
                            <th scope="col">Release</th>
                            {showType && <th scope="col">Type</th>}
                            {columns.map((column) => (
                                <th scope="col" key={column.key}>
                                    {column.label}
                                </th>
                            ))}
                            <th scope="col">Commit</th>
                            <th scope="col">Where it ran</th>
                            <th scope="col">Authors</th>
                            <th scope="col">Announced</th>
                        </tr>
                    </thead>
                    <tbody>
                        {items.map((release) => (
                            <tr key={release.id}>
                                <th scope="row" className="tagcell">
                                    <Link
                                        to="/projects/$project/releases/$releaseId"
                                        params={{ project, releaseId: release.id }}
                                        className="ledger__free cover font-mono"
                                    >
                                        {release.tag}
                                    </Link>
                                    {release.status !== 'ready' && (
                                        <span className="ledger__under">
                                            <StatusStamp release={release.status} />
                                        </span>
                                    )}
                                </th>
                                {showType && (
                                    <td data-label="Type">{types.get(release.type)?.name ?? release.type}</td>
                                )}
                                {columns.map((column) => {
                                    const has =
                                        release.type === column.typeId &&
                                        Object.hasOwn(release.fields, column.key)

                                    return (
                                        <td key={column.key} data-label={has ? column.label : undefined}>
                                            {has && (
                                                <span className="ledger__free over">
                                                    <FieldValue
                                                        value={release.fields[column.key]}
                                                        type={column.type}
                                                    />
                                                </span>
                                            )}
                                        </td>
                                    )
                                })}
                                <td data-label="Commit" className="ledger__fit">
                                    {release.commitSha ? <Commit sha={release.commitSha} /> : '—'}
                                </td>
                                <td data-label="Where it ran">
                                    {/* The configuration says each place's colour and order. */}
                                    {config.isPending ? (
                                        <span className="sr">Reading</span>
                                    ) : (
                                        <RanCell release={release} places={places} />
                                    )}
                                </td>
                                <td
                                    data-label={release.authors.length > 0 ? 'Authors' : undefined}
                                    className="ledger__fit"
                                >
                                    <Authors authors={release.authors} />
                                </td>
                                <td data-label="Announced" className="text-ink-soft">
                                    <time dateTime={release.createdAt} title={timeText(release.createdAt)}>
                                        {ageText(release.createdAt, now)}
                                    </time>
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
            {releases.hasNextPage && (
                <p>
                    <button
                        type="button"
                        className="btn"
                        disabled={releases.isFetchingNextPage}
                        onClick={() => void releases.fetchNextPage()}
                    >
                        {releases.isFetchingNextPage ? 'Loading…' : 'Load more'}
                    </button>
                </p>
            )}
        </>
    )
}

/** Rows that stand for the releases while they are read. */
function Waiting() {
    return (
        <div className="waits" aria-busy="true">
            <span className="sr">Loading releases…</span>
            {[0, 1, 2, 3, 4].map((row) => (
                <div key={row} className="waits__row" aria-hidden="true">
                    <span className="wait" />
                    <span className="wait" />
                    <span className="wait" />
                    <span className="wait" />
                </div>
            ))}
        </div>
    )
}

/** What to do when the list is empty: undo what hides the releases, or announce the first. */
function NothingListed({
    search,
    archived,
    mayMakeTokens,
    set,
    reset
}: {
    search: ReleaseSearch
    archived: boolean
    mayMakeTokens: boolean
    set: (change: Partial<ReleaseSearch>) => void
    reset: () => void
}) {
    const any = () => set({ status: 'all' })
    const filtered = Boolean(search.q || search.type || (search.status && search.status !== 'all'))
    const [heading, words] = filtered
        ? [
              'No release matches these filters.',
              search.status === 'all'
                  ? 'Try other filters, or reset them.'
                  : 'Show those of any status, or clear the filters.'
          ]
        : search.status === 'all'
          ? // An archived project takes no announcement, so none is suggested.
            [
                'No release yet',
                `This project has no release${archived ? '.' : ' yet. Announce one from CI: it appears here.'}`
            ]
          : [
                'No release is ready or building.',
                `${archived ? 'Show' : 'Announce one from CI, or show'} releases of any status.`
            ]

    return (
        <div className="empty">
            <span className="empty__line" aria-hidden="true">
                {filtered ? <SearchIcon /> : <GateIcon state="open" />}
            </span>
            <h2 className="h">{heading}</h2>
            <p className="text-ink-soft">{words}</p>
            <p className="flex flex-wrap gap-2">
                {search.status !== 'all' && (
                    <button type="button" className="btn" onClick={any}>
                        Any status
                    </button>
                )}
                {filtered && (
                    <button type="button" className="btn btn--quiet" onClick={reset}>
                        Reset filters
                    </button>
                )}
                {!filtered && search.status === 'all' && !archived && mayMakeTokens && (
                    <Link to="/tokens" className="btn btn--main">
                        Create a CI token
                    </Link>
                )}
            </p>
        </div>
    )
}

/**
 * The fields shown as columns: the first two marked "show on list" (04 §8.3), of the one type listed, or of
 * the only type the listed releases have. With several types, a column would hold one type's field only.
 */
function listColumns(types: Map<string, TypeInfo>, items: ReleaseView[]) {
    const typeId = items[0]?.type

    if (typeId === undefined || items.some((release) => release.type !== typeId)) {
        return []
    }

    const type = types.get(typeId)

    return (type?.fields ?? [])
        .filter((field) => field.showOnList)
        .slice(0, 2)
        .map((field) => ({ ...field, typeId }))
}

export function Release() {
    const { project, releaseId } = useParams({ from: '/projects/$project/releases/$releaseId' })

    return (
        <OrgGate title="Release" wide ownHeading>
            {(me, organization) => (
                <ReleaseDetail
                    key={releaseId}
                    project={project}
                    releaseId={releaseId}
                    user={me.user}
                    organization={organization}
                />
            )}
        </OrgGate>
    )
}

function ReleaseDetail({
    project,
    releaseId,
    user,
    organization
}: {
    project: string
    releaseId: string
    user: Me['user']
    organization: PinnedOrganization
}) {
    const { id: org, client, stopped } = organization
    const navigate = useNavigate()
    // One clock for every age on the page, so that no two of them disagree.
    const now = useNow()
    // Where the router has arrived, not where it is going, whose state is for another page.
    const arrived = useRouterState({ select: (state) => state.resolvedLocation })
    const carried = arrived?.state.created
    const [created, setCreated] = useState<Created>()
    const detail = useQuery({
        queryKey: ['release', org, releaseId],
        queryFn: () => client.release(releaseId),
        enabled: !stopped
    })
    const config = useQuery({
        queryKey: ['config', org, project],
        queryFn: () => client.config(project),
        enabled: !stopped
    })

    // What became of a send is said once: a reload, or coming back here, does not say it again.
    useEffect(() => {
        if (!carried) return
        setCreated(carried)
        void navigate({
            to: '/projects/$project/releases/$releaseId',
            params: { project, releaseId },
            replace: true,
            state: {}
        })
    }, [carried, navigate, project, releaseId])

    if (detail.isPending) {
        return (
            <>
                <h1 className="title">Release</h1>
                <ProjectNotes project={project} organization={organization} />
                <p>Loading the release…</p>
            </>
        )
    }

    if (!detail.data) {
        return (
            <>
                <h1 className="title">Release</h1>
                <ProjectNotes project={project} organization={organization} />
                {created?.releaseId === releaseId && <CreatedNote created={created} />}
                <ErrorNote error={detail.error} />
            </>
        )
    }

    const { release, changes, project: owner, events, olderEvents } = detail.data

    // The id names the release in the whole organization: a link written before a rename, or with the
    // project's id, opens it under the project's slug now.
    if (owner.slug !== project) {
        return (
            <Navigate
                to="/projects/$project/releases/$releaseId"
                params={{ project: owner.slug, releaseId: release.id }}
                replace
            />
        )
    }

    const type = releaseTypesOf(config.data).get(release.type)
    const defined = new Set(type?.fields.map((field) => field.key))
    const fields = [
        ...(type?.fields ?? []).filter((field) => Object.hasOwn(release.fields, field.key)),
        // Values of fields the type no longer defines are still shown, under their key.
        ...Object.keys(release.fields)
            .filter((key) => !defined.has(key))
            .map((key) => ({ key, label: key, type: 'text' }))
    ]

    return (
        <>
            <ProjectNotes project={project} organization={organization} />
            <header className="space-y-2">
                <h1 className="title">{release.tag}</h1>
                <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-s text-ink-soft">
                    <StatusStamp release={release.status} />
                    <span>{type?.name ?? release.type}</span>
                    {release.commitSha && (
                        <span className="font-mono" title={release.commitSha}>
                            {release.commitSha.slice(0, 7)}
                        </span>
                    )}
                    <span>
                        announced by {actorText(release.announcedBy)}{' '}
                        <time dateTime={release.createdAt}>{ageText(release.createdAt, now)}</time>
                    </span>
                    {release.revision > 1 && <span>build {release.revision}</span>}
                </p>
            </header>
            <ErrorNote error={config.error} />
            {/* Once the configuration is read, so that the fields it waits for are named. */}
            {created?.releaseId === release.id && !config.isPending && (
                <CreatedNote
                    created={created}
                    release={release}
                    type={
                        config.data
                            ? typesTakingManual(config.data).find(({ id }) => id === release.type)
                            : undefined
                    }
                />
            )}
            {release.supersededBy && (
                <p>
                    Superseded by{' '}
                    <Link
                        to="/projects/$project/releases/$releaseId"
                        params={{ project, releaseId: release.supersededBy }}
                        className="underline"
                    >
                        a newer release
                    </Link>
                    .
                </p>
            )}
            <ActionPanel
                release={release}
                pageId={releaseId}
                project={owner}
                user={user}
                organization={organization}
                now={now}
                published={config.data}
            />
            <div className="grid items-start gap-8 pt-4 lg:grid-cols-[minmax(0,1.8fr)_minmax(0,1fr)]">
                {release.changesCount > 0 && (
                    <Changes key={release.id} changes={changes} count={release.changesCount} />
                )}
                <div className={release.changesCount > 0 ? 'space-y-8' : 'space-y-8 lg:col-span-2'}>
                    <ReleaseRuns
                        releaseId={release.id}
                        projectId={owner.id}
                        organization={organization}
                        now={now}
                        build={release.revision}
                    />
                    <section aria-label="Details" className="space-y-2">
                        <h2 className="text-lg font-medium">Details</h2>
                        <dl className="grid grid-cols-[fit-content(40%)_minmax(0,1fr)] gap-x-6 gap-y-1 border-t border-ink pt-3 text-sm [&_dd]:wrap-anywhere [&_dt]:wrap-anywhere">
                            <dt className="font-medium">Version</dt>
                            <dd className="font-mono">{release.version}</dd>
                            <dt className="font-medium">Commit</dt>
                            <dd className="font-mono">{release.commitSha ?? '—'}</dd>
                            {release.ref && (
                                <>
                                    <dt className="font-medium">Ref</dt>
                                    <dd className="font-mono">{release.ref}</dd>
                                </>
                            )}
                            {release.url && (
                                <>
                                    <dt className="font-medium">Build</dt>
                                    <dd>
                                        <FieldValue value={release.url} type="url" />
                                    </dd>
                                </>
                            )}
                            {release.buildUrl && (
                                <>
                                    <dt className="font-medium">Build log</dt>
                                    <dd>
                                        <FieldValue value={release.buildUrl} type="url" />
                                    </dd>
                                </>
                            )}
                            {release.authors.length > 0 && (
                                <>
                                    <dt className="font-medium">Authors</dt>
                                    <dd>
                                        {release.authors
                                            .map(({ name, commits }) =>
                                                commits > 0
                                                    ? `${name} (${commits} commit${commits === 1 ? '' : 's'})`
                                                    : name
                                            )
                                            .join(', ')}
                                    </dd>
                                </>
                            )}
                            {fields.map((field) => (
                                <div key={field.key} className="contents">
                                    <dt className="font-medium">{field.label}</dt>
                                    <dd>
                                        <FieldValue value={release.fields[field.key]} type={field.type} />
                                    </dd>
                                </div>
                            ))}
                        </dl>
                    </section>
                </div>
            </div>
            <h2 className="text-lg font-medium">What happened</h2>
            {olderEvents && (
                <p className="text-sm">Older events are not shown: these are the latest {events.length}.</p>
            )}
            <Timeline events={events} />
        </>
    )
}

function Timeline({ events }: { events: ReleaseEventView[] }) {
    return (
        <ol className="space-y-1 text-sm">
            {events.map((event) => (
                <li key={event.id}>
                    <time dateTime={event.createdAt}>{timeText(event.createdAt)}</time>{' '}
                    {EVENT_TEXT[event.type] ?? event.type}, by {actorText(event.actor)}
                    {Object.keys(event.payload).length > 0 && (
                        <code className="ml-2 text-xs">{JSON.stringify(event.payload)}</code>
                    )}
                </li>
            ))}
        </ol>
    )
}
