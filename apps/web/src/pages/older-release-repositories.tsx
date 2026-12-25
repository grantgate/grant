// SPDX-License-Identifier: Apache-2.0
// Which project each repository of the older release route belongs to, and which field of each release type
// takes its artifact. A save goes over the version the rows were copied from, so that nobody undoes a save
// they have not seen.

import { canonicalJson, takesSent } from '@grantgate/config-model'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useBlocker } from '@tanstack/react-router'
import { type FormEvent, useEffect, useRef, useState } from 'react'
import { type Api, ApiError, type LegacyReleaseSettings, type Project, type PublishedConfig } from '../api.ts'
import type { PinnedOrganization } from '../org-gate.tsx'
import { Button, ErrorNote } from '../ui.tsx'
import { legacyReleaseKey, Refused, Saved, useSave } from './older-release-save.tsx'

interface Row {
    key: string
    repository: string
    project: string
    /** For each project chosen in this row, the field of each release type, so that going back finds them. */
    fields: Record<string, Record<string, string>>
}

interface Written {
    /** The ETag of the settings the rows were copied from. */
    base: string | null
    rows: Row[]
    /** Changed here, and not saved. */
    edited: boolean
}

const copied = ({ etag, repositories }: LegacyReleaseSettings): Written => ({
    base: etag,
    edited: false,
    rows: Object.entries(repositories).map(([repository, { project, artifactField }]) => ({
        key: `saved:${repository}`,
        repository,
        project,
        fields: Object.fromEntries([[project, artifactField]])
    }))
})

/** `record[key]`, or undefined: a key such as `constructor` is not found on the prototype. */
const own = <T,>(record: Record<string, T>, key: string) =>
    Object.hasOwn(record, key) ? record[key] : undefined

const chosenIn = ({ fields, project }: Row) => own(fields, project) ?? {}

const nameId = (key: string) => `${key}-repository`
const projectId = (key: string) => `${key}-project`
const artifactId = (key: string, type: string) => `${key}-artifact-${type}`
const ADD = 'add-repository'

/** The control of a row that a finding's pointer is about. */
function controlAt(pointer: string, rows: Row[]) {
    // The route's own findings escape a `/` in a name (RFC 6901); those of the body's shape do not. Of two
    // names that both begin the pointer, the longer is the one meant.
    const spelled = rows
        .flatMap((row) => {
            const name = row.repository.trim()

            return [name, name.replaceAll('~', '~0').replaceAll('/', '~1')].map((as) => ({ row, as }))
        })
        .sort((a, b) => b.as.length - a.as.length)
    const found = spelled.find(({ as }) => `${pointer}/`.startsWith(`/repositories/${as}/`))

    if (!found) return undefined

    const [part, type] = pointer.slice(`/repositories/${found.as}/`.length).split('/')
    const id =
        part === 'project'
            ? projectId(found.row.key)
            : part === 'artifactField' && type !== undefined
              ? artifactId(found.row.key, type)
              : nameId(found.row.key)

    return { id, name: found.row.repository.trim() }
}

export function Repositories({
    organization,
    client,
    viewer,
    projects,
    settings
}: {
    organization: PinnedOrganization
    client: Api
    viewer: string
    projects: Project[]
    settings: LegacyReleaseSettings
}) {
    const queryClient = useQueryClient()
    const [written, setWritten] = useState(() => copied(settings))
    const { busy, saved, error, save, fail, edited } = useSave(organization)
    const added = useRef(0)
    /** The control to move to once it is on the page. */
    const focus = useRef<string | null>(null)

    // Untouched, the rows follow what is saved. Once written on, they keep the version they were copied from.
    // Only news moves them: right after a save the settings shown are still the ones from before it.
    const [seen, setSeen] = useState(settings)

    if (seen !== settings) {
        setSeen(settings)

        if (!written.edited && written.base !== settings.etag) {
            setWritten(copied(settings))
            // What was said of the last save was said of other rows.
            if (saved || error) edited()
        }
    }

    useEffect(() => {
        if (focus.current === null) return

        document.getElementById(focus.current)?.focus()
        focus.current = null
    })

    useBlocker({
        shouldBlockFn: () =>
            written.edited && !window.confirm('Leave this page? Changes not saved here are lost.'),
        enableBeforeUnload: () => written.edited
    })

    const write = (rows: Row[]) => {
        setWritten((current) => ({ ...current, rows, edited: true }))
        edited()
    }
    const showTheirs = () => {
        const theirs = copied(settings)
        const [first] = theirs.rows

        focus.current = first ? nameId(first.key) : ADD
        setWritten(theirs)
        // What was said of the rows that are dropped no longer holds.
        edited()
    }
    const change = (key: string, patch: Partial<Row>) =>
        write(written.rows.map((row) => (row.key === key ? { ...row, ...patch } : row)))

    /**
     * What is stored once `repositories` is sent. A failure that is no refusal may have lost only the answer:
     * what is stored then says whether the save was taken, so that nobody else gets the blame for it.
     */
    const put = async (repositories: LegacyReleaseSettings['repositories']) => {
        try {
            return await client.saveLegacyRelease(repositories, written.base as string)
        } catch (caught) {
            if (caught instanceof ApiError && caught.status >= 400 && caught.status < 500) throw caught

            const read = await client.legacyRelease().catch(() => null)

            if (!read || canonicalJson(read.repositories) !== canonicalJson(repositories)) throw caught

            return read
        }
    }

    const submit = (event: FormEvent) => {
        event.preventDefault()
        const names = written.rows.map((row) => row.repository.trim())
        const twice = names.find((name, at) => names.indexOf(name) !== at)

        if (twice !== undefined) {
            fail(new Error(`${twice} is listed twice. Remove one of them.`))
            return
        }

        const repositories = Object.fromEntries(
            written.rows.map((row) => [
                row.repository.trim(),
                { project: row.project, artifactField: chosenIn(row) }
            ])
        )

        save(async () => {
            const stored = await put(repositories)
            const now = { ...settings, repositories: stored.repositories, readable: true, etag: stored.etag }

            // A read that started before the save must not put the old rows back.
            await queryClient.cancelQueries({ queryKey: legacyReleaseKey(organization.id, viewer) })
            queryClient.setQueryData(legacyReleaseKey(organization.id, viewer), now)
            setWritten(copied(now))
        })
    }

    return (
        <form onSubmit={submit} className="space-y-3 rounded-md border p-4">
            <h2 className="font-semibold">Repositories</h2>
            <p className="text-sm">
                The <code>repository</code> a pipeline sends, the project its releases belong to, and the
                field of each release type that takes its <code>artifact</code>.
            </p>
            {!settings.readable && (
                <p role="alert" className="text-sm">
                    What is saved for the repositories cannot be read by this version of Grant. Saving them
                    replaces it.
                </p>
            )}
            {written.edited && written.base !== settings.etag && (
                <div role="status" className="text-sm">
                    <p>
                        Someone else saved the repositories since you began changing these. What you wrote is
                        kept, and saving it is refused.
                    </p>
                    <button type="button" className="underline" onClick={showTheirs}>
                        Show what they saved, and drop what you wrote
                    </button>
                </div>
            )}
            {written.base === null && (
                <ErrorNote
                    error={
                        new Error(
                            'These cannot be saved: the answer had no usable ETag. Check that no proxy between you and Grant removes or rewrites that header.'
                        )
                    }
                />
            )}
            {/* Nothing is written while it saves: it would be called saved. */}
            <fieldset disabled={busy || organization.stopped} className="space-y-3">
                {written.rows.map((row, index) => (
                    <fieldset key={row.key} className="space-y-2 border-t pt-3">
                        <legend className="text-sm font-semibold">Repository {index + 1}</legend>
                        <label className="block">
                            <span className="text-sm font-medium">Name</span>
                            <input
                                id={nameId(row.key)}
                                className="mt-1 w-full rounded-md border px-3 py-2"
                                value={row.repository}
                                required
                                placeholder="acme/web"
                                onChange={(event) => change(row.key, { repository: event.target.value })}
                            />
                        </label>
                        <label className="block">
                            <span className="text-sm font-medium">Project</span>
                            <select
                                id={projectId(row.key)}
                                className="mt-1 w-full rounded-md border px-3 py-2"
                                value={row.project}
                                required
                                onChange={(event) => change(row.key, { project: event.target.value })}
                            >
                                <option value="">Choose a project</option>
                                {projects.map((project) => (
                                    <option key={project.id} value={project.slug}>
                                        {project.name}
                                        {project.archived && ' (archived)'}
                                    </option>
                                ))}
                                {row.project && !projects.some((project) => project.slug === row.project) && (
                                    <option value={row.project}>{row.project} (no such project)</option>
                                )}
                            </select>
                        </label>
                        {row.project && (
                            <ArtifactFields
                                organization={organization}
                                client={client}
                                project={projects.find((project) => project.slug === row.project)}
                                row={row.key}
                                chosen={chosenIn(row)}
                                onChange={(chosen) =>
                                    change(row.key, {
                                        fields: { ...row.fields, [row.project]: chosen }
                                    })
                                }
                            />
                        )}
                        <button
                            type="button"
                            className="rounded-md border px-3 py-1 text-sm"
                            onClick={() => {
                                const rest = written.rows.filter((each) => each.key !== row.key)
                                const next = rest[index] ?? rest[index - 1]

                                focus.current = next ? nameId(next.key) : ADD
                                write(rest)
                            }}
                        >
                            Remove repository {index + 1}
                        </button>
                    </fieldset>
                ))}
                <button
                    id={ADD}
                    type="button"
                    className="rounded-md border px-3 py-1 text-sm"
                    onClick={() => {
                        const key = `new:${added.current++}`

                        focus.current = nameId(key)
                        write([...written.rows, { key, repository: '', project: '', fields: {} }])
                    }}
                >
                    Add a repository
                </button>
                <Button type="submit" disabled={written.base === null}>
                    Save repositories
                </Button>
            </fieldset>
            <Refused error={error} at={(pointer) => controlAt(pointer, written.rows)} />
            <Saved saved={saved} />
        </form>
    )
}

/** Field types the artifact of an old payload, one text, can be. */
const ARTIFACT_FIELDS = new Set(['text', 'url', 'image_ref'])

const list = (value: unknown): Record<string, unknown>[] =>
    Array.isArray(value)
        ? value.filter((item): item is Record<string, unknown> => item !== null && typeof item === 'object')
        : []

/** The release types a pipeline can announce, with the fields that can take its artifact. */
function announced(config: PublishedConfig | null | undefined) {
    return list(config?.document.releaseTypes)
        .filter((type) =>
            list((type.detection as { sources?: unknown } | undefined)?.sources).some((source) =>
                takesSent(source, 'api')
            )
        )
        .map((type) => ({
            id: String(type.id),
            name: String(type.name ?? type.id),
            fields: list(type.fields)
                .filter((field) => ARTIFACT_FIELDS.has(String(field.type)))
                .map((field) => ({ key: String(field.key), label: String(field.label ?? field.key) }))
        }))
}

function ArtifactFields({
    organization,
    client,
    project,
    row,
    chosen,
    onChange
}: {
    organization: PinnedOrganization
    client: Api
    project: Project | undefined
    row: string
    chosen: Record<string, string>
    onChange: (chosen: Record<string, string>) => void
}) {
    // The key the other pages keep a project's published configuration under.
    const config = useQuery({
        queryKey: ['config', organization.id, project?.slug],
        queryFn: () => client.config(project?.slug as string),
        enabled: !organization.stopped && project !== undefined
    })

    if (project && config.data === undefined) {
        if (!config.error) return <p className="text-sm">Loading…</p>

        return (
            <>
                <ErrorNote error={config.error} />
                {Object.entries(chosen).map(([type, field]) => (
                    <p key={type} className="text-sm">
                        Kept as saved: the artifact of {type} goes to {field}.
                    </p>
                ))}
            </>
        )
    }

    const types = announced(config.data)
    // What is saved for a type that is gone, or that takes nothing from the API now, stays in sight.
    const published = new Map(list(config.data?.document.releaseTypes).map((type) => [String(type.id), type]))
    const stale = Object.keys(chosen)
        .filter((id) => !types.some((type) => type.id === id))
        .map((id) => ({ id, name: String(published.get(id)?.name ?? id), fields: [] }))
    /** Why a saved field is not among those to choose from. */
    const why = (id: string, field: string) => {
        const type = published.get(id)

        if (type && !types.some((each) => each.id === id)) return 'this type takes nothing from the API'

        return list(type?.fields).some((each) => each.key === field)
            ? 'not text, a URL or an image reference'
            : 'not in the project'
    }

    return (
        <>
            {/* A later read that failed leaves what was read before in sight: it is still what is sent. */}
            <ErrorNote error={config.error} />
            {project && config.data === null && (
                <p className="text-sm">
                    {project.name} has no published configuration yet. Publish it first.
                </p>
            )}
            {[...types, ...stale].map((type) => {
                const value = own(chosen, type.id) ?? ''

                return (
                    <label key={type.id} className="block">
                        <span className="text-sm font-medium">Artifact of {type.name}</span>
                        <select
                            id={artifactId(row, type.id)}
                            className="mt-1 w-full rounded-md border px-3 py-2"
                            value={value}
                            onChange={(event) => {
                                const { [type.id]: _, ...others } = chosen
                                const picked = event.target.value

                                onChange(picked ? { ...others, [type.id]: picked } : others)
                            }}
                        >
                            <option value="">No field: a build with an artifact is refused</option>
                            {type.fields.map((field) => (
                                <option key={field.key} value={field.key}>
                                    {field.label}
                                </option>
                            ))}
                            {value && !type.fields.some((field) => field.key === value) && (
                                <option value={value}>
                                    {value} ({why(type.id, value)})
                                </option>
                            )}
                        </select>
                    </label>
                )
            })}
        </>
    )
}
