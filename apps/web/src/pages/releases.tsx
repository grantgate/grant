// SPDX-License-Identifier: Apache-2.0
// A project's releases (05 §5–6, 09 §13.4): the list, newest first and filtered in the URL so it can be
// shared, and one release with its fields and what happened to it. Buttons to run actions on a release come
// with runs; this is what CI announced, as Grant read it.

import { RELEASE_STATUSES, type ReleaseEventType, type ReleaseStatus } from '@grantgate/config-model'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { Link, Navigate, useNavigate, useParams, useRouterState, useSearch } from '@tanstack/react-router'
import { type FormEvent, Fragment, useEffect, useRef, useState } from 'react'
import type {
    PublishedConfig,
    ReleaseChangeView,
    ReleaseEventView,
    ReleaseFilter,
    ReleaseView
} from '../api.ts'
import { OrgGate, type PinnedOrganization } from '../org-gate.tsx'
import { AccessNote } from '../project-access-note.tsx'
import { ErrorNote } from '../ui.tsx'
import { ArchivedNote } from './project-archive.tsx'
import { CreatedNote } from './release-created.tsx'
import { type Created, typesTakingManual, useCreating } from './release-form.ts'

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

const relative = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })

/** `5 minutes ago`, `yesterday`, or the day (in the reader's zone) once it is more than a month ago. */
export function ageText(at: string, now = Date.now(), timeZone?: string) {
    const seconds = Math.round((new Date(at).getTime() - now) / 1000)
    const steps: Array<[Intl.RelativeTimeFormatUnit, number]> = [
        ['second', 60],
        ['minute', 60],
        ['hour', 24],
        ['day', 30]
    ]
    let value = seconds

    for (const [unit, size] of steps) {
        if (Math.abs(value) < size) {
            return unit === 'second' ? 'just now' : relative.format(value, unit)
        }

        value = Math.round(value / size)
    }

    // The day in the reader's zone, as a release's page shows its times.
    return new Intl.DateTimeFormat('en', { dateStyle: 'medium', ...(timeZone && { timeZone }) }).format(
        new Date(at)
    )
}

/** A moment in the reader's own time zone, which it names. */
export function timeText(at: string, timeZone?: string) {
    return new Intl.DateTimeFormat('en', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
        timeZoneName: 'short',
        ...(timeZone && { timeZone })
    }).format(new Date(at))
}

/** Whether a value from outside is safe to link to. */
const isWebUrl = (value: string) => /^https?:\/\//i.test(value)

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

/** Where to go within a project, and what is to be known of it on each of its pages. */
export function ProjectNav({
    project,
    current,
    organization,
    saysAccess = true,
    focusNote = false,
    onNoteFocused,
    onRestored
}: {
    project: string
    current: 'releases' | 'configuration' | 'export'
    organization: PinnedOrganization
    /** Off on a page that says itself that the roles in the project could not be read. */
    saysAccess?: boolean
    /** This page has just archived the project. */
    focusNote?: boolean
    onNoteFocused?: () => void
    onRestored?: () => void
}) {
    const item = (here: boolean) => (here ? 'font-semibold' : 'underline')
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

    const links = (
        <nav aria-label="Project" className="flex gap-4 text-sm">
            {/* The router marks the link of the page shown as current: exactly, but for a release's page,
                which is among the releases. */}
            <Link to="/projects" className="underline" activeOptions={{ exact: true }}>
                All projects
            </Link>
            <Link
                to="/projects/$project/releases"
                params={{ project }}
                className={item(current === 'releases')}
            >
                Releases
            </Link>
            <Link
                to="/projects/$project"
                params={{ project }}
                className={item(current === 'configuration')}
                activeOptions={{ exact: true }}
            >
                Configuration
            </Link>
            <Link to="/projects/$project/export" params={{ project }} className={item(current === 'export')}>
                Export
            </Link>
        </nav>
    )

    return (
        <>
            {links}
            <ErrorNote error={error}>
                {unread && <p className="mt-1">So this page cannot say whether the project is archived.</p>}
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

    return (
        <OrgGate title={named?.project === project ? `Releases of ${named.name}` : 'Releases'} wide>
            {(_me, organization) => (
                <ReleaseList key={project} project={project} organization={organization} onName={setNamed} />
            )}
        </OrgGate>
    )
}

function ReleaseList({
    project,
    organization,
    onName
}: {
    project: string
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
    const releases = useInfiniteQuery({
        queryKey: ['releases', org, project, filter],
        queryFn: ({ pageParam }) => client.releases(project, filter, pageParam),
        initialPageParam: null as string | null,
        getNextPageParam: (page) => page.nextCursor,
        enabled: !stopped
    })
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
    const items = releases.data?.pages.flatMap((page) => page.items) ?? []
    // The type column says nothing when there is one type (05 §5.2), or one is chosen.
    // Releases of a type the configuration no longer has still need the column to be told apart.
    const listedTypes = new Set(items.map((release) => release.type))
    const showType =
        !search.type &&
        (types.size !== 1 || listedTypes.size > 1 || [...listedTypes].some((id) => !types.has(id)))
    const columns = items.length > 0 ? listColumns(types, items) : []

    const set = (change: Partial<ReleaseSearch>) =>
        navigate({ search: (before) => readReleaseSearch({ ...before, ...change }), replace: true })
    const find = (event: FormEvent) => {
        event.preventDefault()
        void set({ q: typed.trim() })
    }

    return (
        <>
            <ProjectNav project={project} current="releases" organization={organization} saysAccess={false} />
            {creating.ready && creating.blocked === null && (
                <p>
                    <Link
                        to="/projects/$project/releases/new"
                        params={{ project }}
                        className="inline-block rounded-md bg-brand px-4 py-2 font-medium text-white"
                    >
                        Create release
                    </Link>
                </p>
            )}
            <form onSubmit={find} className="flex flex-wrap items-end gap-3" aria-label="Filter releases">
                <label className="block">
                    <span className="text-sm font-medium">Tag</span>
                    <input
                        type="search"
                        className="mt-1 block rounded-md border px-3 py-2"
                        value={typed}
                        onChange={(event) => setTyped(event.target.value)}
                        placeholder="v1.4"
                        maxLength={MAX_SEARCH}
                    />
                </label>
                <label className="block">
                    <span className="text-sm font-medium">Type</span>
                    <select
                        className="mt-1 block rounded-md border px-3 py-2"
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
                <label className="block">
                    <span className="text-sm font-medium">Status</span>
                    <select
                        className="mt-1 block rounded-md border px-3 py-2"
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
                <button type="submit" className="rounded-md border px-3 py-2">
                    Find
                </button>
            </form>
            {releases.isPending && <p>Loading releases…</p>}
            <ErrorNote error={releases.error} />
            {/* A project that is not there fails both: say it once. */}
            {!releases.error && <ErrorNote error={config.error} />}
            {/* Why there is no button to create one, where the roles could not be read. */}
            <AccessNote
                access={creating.access}
                unknown="So this page cannot say whether you may create releases."
                besides={releases.error ?? config.error}
            />
            {releases.data && items.length === 0 && (
                <p>
                    {search.q || search.type || (search.status && search.status !== 'all')
                        ? 'No release matches these filters.'
                        : search.status === 'all'
                          ? // An archived project takes no announcement, so none is suggested.
                            `This project has no release${archived ? '.' : ' yet. Announce one from CI: it appears here.'}`
                          : `No release is ready or building. ${archived ? 'Show' : 'Announce one from CI, or show'} releases of any status.`}
                </p>
            )}
            {items.length > 0 && (
                <table className="w-full text-left text-sm">
                    <thead>
                        <tr>
                            <th className="py-1">Release</th>
                            {showType && <th>Type</th>}
                            {columns.map((column) => (
                                <th key={column.key}>{column.label}</th>
                            ))}
                            <th>Commit</th>
                            <th>Announced</th>
                        </tr>
                    </thead>
                    <tbody>
                        {items.map((release) => (
                            <tr key={release.id} className="border-t">
                                <td className="py-1">
                                    <Link
                                        to="/projects/$project/releases/$releaseId"
                                        params={{ project, releaseId: release.id }}
                                        className="font-mono underline"
                                    >
                                        {release.tag}
                                    </Link>
                                    {release.status !== 'ready' && (
                                        <span className="ml-2 text-xs">{STATUS_TEXT[release.status]}</span>
                                    )}
                                </td>
                                {showType && <td>{types.get(release.type)?.name ?? release.type}</td>}
                                {columns.map((column) => (
                                    <td key={column.key}>
                                        {release.type === column.typeId &&
                                            Object.hasOwn(release.fields, column.key) && (
                                                <FieldValue
                                                    value={release.fields[column.key]}
                                                    type={column.type}
                                                />
                                            )}
                                    </td>
                                ))}
                                <td className="font-mono">{release.commitSha?.slice(0, 9) ?? '—'}</td>
                                <td>
                                    <time dateTime={release.createdAt}>{ageText(release.createdAt)}</time>
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
            {releases.hasNextPage && (
                <button
                    type="button"
                    className="rounded-md border px-3 py-2"
                    disabled={releases.isFetchingNextPage}
                    onClick={() => void releases.fetchNextPage()}
                >
                    {releases.isFetchingNextPage ? 'Loading…' : 'Load more'}
                </button>
            )}
        </>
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
        <OrgGate title="Release" wide>
            {(_me, organization) => (
                <ReleaseDetail
                    key={releaseId}
                    project={project}
                    releaseId={releaseId}
                    organization={organization}
                />
            )}
        </OrgGate>
    )
}

function ReleaseDetail({
    project,
    releaseId,
    organization
}: {
    project: string
    releaseId: string
    organization: PinnedOrganization
}) {
    const { id: org, client, stopped } = organization
    const navigate = useNavigate()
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
                <ProjectNav project={project} current="releases" organization={organization} />
                <p>Loading the release…</p>
            </>
        )
    }

    if (!detail.data) {
        return (
            <>
                <ProjectNav project={project} current="releases" organization={organization} />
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
            <ProjectNav project={project} current="releases" organization={organization} />
            <h2 className="font-mono text-2xl font-semibold">{release.tag}</h2>
            <p>
                <span className="font-medium">{STATUS_TEXT[release.status]}</span> ·{' '}
                {type?.name ?? release.type} · announced by {actorText(release.announcedBy)}{' '}
                <time dateTime={release.createdAt}>{ageText(release.createdAt)}</time>
                {release.revision > 1 && ` · build ${release.revision}`}
            </p>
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
            <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1 text-sm">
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
            {release.changesCount > 0 && (
                <Changes key={release.id} changes={changes} count={release.changesCount} />
            )}
            <h3 className="text-lg font-semibold">What happened</h3>
            {olderEvents && (
                <p className="text-sm">Older events are not shown: these are the latest {events.length}.</p>
            )}
            <Timeline events={events} />
        </>
    )
}

/** How many changes are shown before the reader asks for the rest. */
const CHANGES_SHOWN = 5

/** What is in a release, newest first. Everything a change says is written as text. */
function Changes({ changes, count }: { changes: ReleaseChangeView[]; count: number }) {
    const [all, setAll] = useState(false)

    return (
        <section aria-label="Changes" className="space-y-2">
            <h3 className="text-lg font-semibold">Changes ({count})</h3>
            <ul className="space-y-1 text-sm">
                {(all ? changes : changes.slice(0, CHANGES_SHOWN)).map((change, at) => (
                    // A change has no id, and the list never changes its order.
                    // biome-ignore lint/suspicious/noArrayIndexKey: see above
                    <li key={at}>
                        <Change change={change} />
                    </li>
                ))}
            </ul>
            {changes.length > CHANGES_SHOWN && (
                <button type="button" className="underline" aria-expanded={all} onClick={() => setAll(!all)}>
                    {all ? 'Show fewer changes' : `Show all ${changes.length} changes`}
                </button>
            )}
            {count > changes.length && (
                <p className="text-sm">Grant keeps the first {changes.length} of them.</p>
            )}
        </section>
    )
}

function Change({ change }: { change: ReleaseChangeView }) {
    const { sha, message, author, pr, prUrl, issues } = change
    const number = pr !== null && `#${pr}`
    const about = [
        author?.name,
        // Alone, a change that says nothing is named by its commit.
        message && sha && (
            <span key="sha" className="font-mono">
                {sha.slice(0, 7)}
            </span>
        ),
        prUrl && isWebUrl(prUrl) ? (
            <a key="pr" href={prUrl} target="_blank" rel="noopener noreferrer" className="underline">
                {number || 'Pull request'}
            </a>
        ) : (
            number
        ),
        issues.join(', ')
    ].filter(Boolean)

    return (
        <>
            <span className="break-words">
                {message || <span className="font-mono">{sha.slice(0, 7)}</span>}
            </span>
            <span className="block text-xs opacity-70">
                {about.map((part, at) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one change stay as they are
                    <Fragment key={at}>
                        {at > 0 && ' · '}
                        {part}
                    </Fragment>
                ))}
            </span>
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
