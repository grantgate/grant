// SPDX-License-Identifier: Apache-2.0
// Creating a release by hand (09 §13.4): the form asks for what the published release type asks for, and
// sends it once. What became of it is said on the release's page.

import { useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams } from '@tanstack/react-router'
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { ApiError, apiFor, type NewRelease } from '../api.ts'
import { OrgGate, type PinnedOrganization, useAskAgainWhenRefused } from '../org-gate.tsx'
import { AccessNote } from '../project-access-note.tsx'
import { Button, ErrorNote, useShown } from '../ui.tsx'
import {
    type Blocked,
    type FormField,
    type FormType,
    fieldsToSend,
    offsetAt,
    stillFits,
    useCreating
} from './release-form.ts'
import { ProjectNav } from './releases.tsx'

export function CreateRelease() {
    const { project } = useParams({ from: '/projects/$project/releases/new' })

    return (
        <OrgGate title="Create a release" wide>
            {(_me, organization) => (
                <CreatePage key={project} project={project} organization={organization} />
            )}
        </OrgGate>
    )
}

/** The project and configuration the form was built from, which it keeps until the person reloads it. */
interface Built {
    id: string
    revisionId: string | null
    types: FormType[]
    slug: string
}

function CreatePage({ project, organization }: { project: string; organization: PinnedOrganization }) {
    const creating = useCreating(project, organization)
    const [built, setBuilt] = useState<Built>()
    // Once shown the form stays, so that what was typed outlasts a change that keeps it from being sent.
    const latest = creating.ready && creating.types.length > 0 ? creating : undefined

    // From what was read on this visit: a copy from before may be of a configuration since replaced.
    const usable = latest?.blocked === null && latest.fresh ? latest : undefined

    // Another project under the address is another form: nothing typed for the one is sent to the other.
    if (usable?.id !== undefined && built?.id !== usable.id) {
        setBuilt({ id: usable.id, revisionId: usable.revisionId, types: usable.types, slug: usable.slug })
    }

    const published =
        built && latest && latest.id === built.id && latest.revisionId !== built.revisionId
            ? latest
            : undefined

    return (
        <>
            <ProjectNav project={project} current="releases" organization={organization} saysAccess={false} />
            {!creating.ready && creating.waiting && <p>Loading…</p>}
            {!creating.ready && <ErrorNote error={creating.error} />}
            {!built && latest?.blocked === null && !latest.fresh && <p>Loading…</p>}
            {!built && usable && usable.id === undefined && (
                <p role="alert" className="text-sm">
                    This project is not among your organization’s projects any more. Find it on the Projects
                    page.
                </p>
            )}
            {creating.ready && creating.error && (
                <ErrorNote error={creating.error}>
                    <p className="mt-1">
                        The published configuration could not be read again, so this page may be out of date.
                    </p>
                    <button
                        type="button"
                        className="mt-1 underline"
                        aria-disabled={creating.asking}
                        onClick={() => {
                            if (!creating.asking) creating.again()
                        }}
                    >
                        {creating.asking ? 'Reading…' : 'Retry reading the configuration'}
                    </button>
                </ErrorNote>
            )}
            <AccessNote
                access={creating.access}
                unknown="So this page cannot say whether you may create releases."
                besides={creating.ready ? undefined : creating.error}
            />
            {creating.ready && creating.blocked && <WhyNot project={project} blocked={creating.blocked} />}
            {built && (
                <ReleaseForm
                    key={built.id}
                    project={project}
                    id={built.id}
                    slug={built.slug}
                    types={built.types}
                    organization={organization}
                    blocked={!creating.ready || creating.blocked !== null}
                    newer={published?.types}
                    onReload={() =>
                        published &&
                        setBuilt({
                            id: built.id,
                            revisionId: published.revisionId,
                            types: published.types,
                            slug: published.slug
                        })
                    }
                />
            )}
        </>
    )
}

function WhyNot({ project, blocked }: { project: string; blocked: Blocked }) {
    const configuration = (
        <Link to="/projects/$project" params={{ project }} className="underline">
            configuration
        </Link>
    )
    const why: Record<Blocked, ReactNode> = {
        forbidden:
            'Your roles in this organization and in this project do not allow creating releases. A project admin, or an owner or admin of the organization, can give you the deployer role.',
        archived: 'An archived project takes no new releases. Restore it to create one.',
        unpublished: (
            <>Nothing is published yet, so this project has no release type. Publish its {configuration}.</>
        ),
        no_type: (
            <>
                No release type of this project takes a release made by hand. Add the manual source to a
                release type’s detection sources in the {configuration}, then publish.
            </>
        )
    }

    return <p className="text-sm">{why[blocked]}</p>
}

/** What a refusal says of single fields, by key. */
function refusedFields(error: unknown, type: FormType): Record<string, string> {
    if (!(error instanceof ApiError)) return {}

    const { issues = [], missing = [] } = (error.body.details ?? {}) as {
        issues?: Array<{ field: string; message: string }>
        missing?: string[]
    }

    if (error.code === 'release.invalid_fields') {
        return Object.fromEntries(issues.map(({ field, message }) => [field, message]))
    }

    if (error.code !== 'release.missing_fields') return {}

    return Object.fromEntries(
        missing.map((key) => [
            key,
            `${type.fields.find((field) => field.key === key)?.label ?? key} is required.`
        ])
    )
}

/** The refusals about what is under "More". */
const IN_MORE = ['release.invalid_commit', 'release.invalid_ref', 'release.invalid_url']

function ReleaseForm({
    project,
    id,
    slug,
    types,
    organization,
    blocked,
    newer,
    onReload
}: {
    /** As the URL holds it. */
    project: string
    /** The project's own, which a rename does not move. */
    id: string
    slug: string
    types: FormType[]
    organization: PinnedOrganization
    blocked: boolean
    /** The types of a configuration published since the form was built. */
    newer: FormType[] | undefined
    onReload: () => void
}) {
    const queryClient = useQueryClient()
    const navigate = useNavigate()
    const askAgainWhenRefused = useAskAgainWhenRefused()
    const shown = useShown()
    const sending = useRef(false)
    const form = useRef<HTMLFormElement>(null)
    const refusal = useRef<HTMLDivElement>(null)
    const [busy, setBusy] = useState(false)
    const [chosen, setChosen] = useState('')
    const [tag, setTag] = useState('')
    // What was typed for each type's fields, kept while another type is looked at.
    const [typed, setTyped] = useState(new Map<string, string>())
    const [more, setMore] = useState({ commit: '', ref: '', url: '' })
    const [moreOpen, setMoreOpen] = useState(false)
    const [mistakes, setMistakes] = useState<Record<string, string>>({})
    const [error, setError] = useState<unknown>(null)
    const type = types.length === 1 ? types[0] : types.find(({ id }) => id === chosen)
    const own = new Map(type?.fields.map(({ key }) => [key, typed.get(`${type.id} ${key}`) ?? '']))

    useEffect(() => {
        if (error) refusal.current?.focus()
    }, [error])

    /** Nothing is taken while a send is on its way, so that its answer is about what is shown. */
    function unlessSending<T>(take: (value: T) => void) {
        return (value: T) => {
            if (!sending.current) take(value)
        }
    }

    const reload = () => {
        if (!newer || sending.current) return

        setTyped((before) => stillFits(before, types, newer))
        // The type chosen stays chosen, also where it was the only one and now is not.
        if (type) setChosen(type.id)
        setMistakes({})
        setError(null)
        onReload()
        // The button that held the focus goes with the old form.
        ;(form.current?.elements.namedItem('tag') as HTMLElement | null)?.focus()
    }

    const send = async (event: FormEvent) => {
        event.preventDefault()
        // A second press arrives before the button is disabled.
        if (sending.current || blocked || !type) return

        const { fields, mistakes: found } = fieldsToSend(type, own)
        setMistakes(found)
        setError(null)
        const [first] = Object.keys(found)

        if (first !== undefined) {
            ;(form.current?.elements.namedItem(`field:${first}`) as HTMLElement | null)?.focus()
            return
        }

        const release: NewRelease = {
            tag: tag.trim(),
            type: type.id,
            ...(more.commit.trim() && { commit: more.commit.trim() }),
            ...(more.ref.trim() && { ref: more.ref.trim() }),
            ...(more.url.trim() && { url: more.url.trim() }),
            ...(Object.keys(fields).length > 0 ? { fields } : {})
        }

        sending.current = true
        setBusy(true)

        try {
            // For the person the page is for: refused once someone else is signed in.
            const made = await apiFor(organization.id, organization.viewer).createRelease(id, release)
            const releaseId = made.release.id
            void queryClient.invalidateQueries({ queryKey: ['releases', organization.id] })
            // A copy read before this send says what no longer holds: the release's page reads it afresh.
            void queryClient.resetQueries({ queryKey: ['release', organization.id, releaseId] })

            // Someone who has gone to another page is not taken from it.
            if (!shown.current) return

            await navigate({
                to: '/projects/$project/releases/$releaseId',
                params: { project: slug, releaseId },
                state: {
                    created: {
                        releaseId,
                        tag: made.release.tag,
                        outcome: made.outcome,
                        warnings: made.warnings
                    }
                }
            })
        } catch (caught) {
            setError(caught)
            setMistakes(refusedFields(caught, type))
            if (caught instanceof ApiError && IN_MORE.includes(caught.code)) setMoreOpen(true)
            askAgainWhenRefused(caught)

            // The project or its configuration may have changed under the form.
            if (caught instanceof ApiError && (caught.status === 409 || caught.status === 422)) {
                void queryClient.invalidateQueries({ queryKey: ['config', organization.id, project] })
                void queryClient.invalidateQueries({ queryKey: ['projects', organization.id] })
            }
        } finally {
            sending.current = false
            setBusy(false)
        }
    }

    return (
        <form ref={form} onSubmit={send} className="max-w-xl space-y-4" aria-label="New release">
            <Control
                id="type"
                label="Release type"
                required
                busy={busy}
                help={types.length === 1 ? undefined : 'Only types that take a release made by hand.'}
            >
                {(props) => (
                    <select
                        {...props}
                        required
                        value={type?.id ?? ''}
                        onChange={(event) =>
                            unlessSending((id: string) => {
                                setChosen(id)
                                setMistakes({})
                                setError(null)
                            })(event.target.value)
                        }
                    >
                        {types.length > 1 && <option value="">Choose a type…</option>}
                        {types.map(({ id, name }) => (
                            <option key={id} value={id}>
                                {name}
                            </option>
                        ))}
                    </select>
                )}
            </Control>
            <Control
                id="tag"
                label="Tag"
                required
                busy={busy}
                help={
                    type?.pattern && (
                        <>
                            Tags of this type match <code>{type.pattern}</code>, a{' '}
                            {type.syntax === 'regex' ? 'regular expression' : 'glob pattern'}.
                        </>
                    )
                }
            >
                {(props) => (
                    <input
                        {...props}
                        required
                        value={tag}
                        onChange={(event) => unlessSending(setTag)(event.target.value)}
                    />
                )}
            </Control>
            {type?.fields.map((field) => (
                <FieldControl
                    key={`${type.id} ${field.key}`}
                    field={field}
                    value={own.get(field.key) ?? ''}
                    mistake={mistakes[field.key]}
                    busy={busy}
                    onChange={unlessSending((value: string) =>
                        setTyped((before) => new Map(before).set(`${type.id} ${field.key}`, value))
                    )}
                />
            ))}
            <details open={moreOpen} onToggle={(event) => setMoreOpen(event.currentTarget.open)}>
                <summary className="cursor-pointer text-sm font-medium">More</summary>
                <div className="mt-3 space-y-4">
                    {/* No length caps: a control cuts what is pasted. The server says what is too long. */}
                    {(
                        [
                            ['commit', 'Commit', 'The commit it was built from: its full or short SHA.'],
                            ['ref', 'Branch or ref', 'Such as main or refs/heads/main.'],
                            ['url', 'Link', 'An https:// address of the build.']
                        ] as const
                    ).map(([key, label, help]) => (
                        <Control key={key} id={key} label={label} help={help} busy={busy}>
                            {(props) => (
                                <input
                                    {...props}
                                    value={more[key]}
                                    onChange={(event) =>
                                        unlessSending((value: string) =>
                                            setMore((before) => ({ ...before, [key]: value }))
                                        )(event.target.value)
                                    }
                                />
                            )}
                        </Control>
                    ))}
                </div>
            </details>
            <div ref={refusal} tabIndex={-1} className="space-y-2">
                <Refusal error={error} slug={slug} />
                {newer && (
                    <div role="status" className="space-y-2 rounded-md border p-3 text-sm">
                        <p>
                            The configuration was published anew since this form was opened. Reload the form:
                            the tag stays, and so does what still fits.
                        </p>
                        <button type="button" className="underline" onClick={reload}>
                            Reload the form
                        </button>
                    </div>
                )}
            </div>
            <div className="max-w-xs">
                <Button type="submit" disabled={busy || blocked || organization.stopped}>
                    {busy ? 'Creating…' : 'Create release'}
                </Button>
            </div>
        </form>
    )
}

/** Why the release was not made, or that it is not known whether it was. */
function Refusal({ error, slug }: { error: unknown; slug: string }) {
    if (!error) return null

    // No answer, or the server failed: the release may or may not be there.
    if (!(error instanceof ApiError) || error.status >= 500) {
        return (
            <ErrorNote
                error={
                    error instanceof ApiError
                        ? error
                        : { message: 'Grant did not answer. Check your connection.' }
                }
            >
                <p className="mt-1">
                    It is not known whether the release was made. Sending the same again is safe: a release is
                    not made twice, and a value it holds is never replaced. One that is still building takes
                    what it lacked, and you are shown it or told that it is there.
                </p>
            </ErrorNote>
        )
    }

    const releaseId = (error.body.details as { releaseId?: unknown } | undefined)?.releaseId
    const listed = (Array.isArray(error.body.errors) ? error.body.errors : []) as Array<{
        pointer: string
        message: string
    }>
    // Where the server's hint is for a request written by hand, this page says what it offers instead.
    const inBrowser: Record<string, string> = {
        'project.archived': 'Restore the project, then create the release again.',
        'release.unknown_type': 'The release types have changed. Reload the form and choose one.'
    }
    const hint = inBrowser[error.code]
    const said = hint ? { message: error.message, hint } : error

    return (
        <ErrorNote error={said}>
            {listed.length > 0 && (
                <ul className="mt-1 list-disc pl-6">
                    {listed.map(({ pointer, message }) => (
                        <li key={`${pointer} ${message}`}>
                            {pointer.slice(1) || 'The request'}: {message}
                        </li>
                    ))}
                </ul>
            )}
            {error.code === 'release.exists' && typeof releaseId === 'string' && (
                <p className="mt-1">
                    <Link
                        to="/projects/$project/releases/$releaseId"
                        params={{ project: slug, releaseId }}
                        className="underline"
                    >
                        Open the release that is there
                    </Link>
                </p>
            )}
        </ErrorNote>
    )
}

interface ControlProps {
    id: string
    name: string
    className: string
    'aria-required'?: true
    'aria-invalid'?: true
    /** While it is sent: not `disabled`, which would take the focus from the control that holds it. */
    'aria-disabled'?: true
    readOnly?: true
    'aria-describedby'?: string
}

/** A labelled control, with its help and what is wrong with it read out as its description. */
function Control({
    id,
    name = id,
    label,
    required,
    help,
    mistake,
    busy,
    children
}: {
    id: string
    name?: string
    label: string
    required?: boolean
    help?: ReactNode
    mistake?: string
    busy?: boolean
    children: (props: ControlProps) => ReactNode
}) {
    const described = [help && `${id}-help`, mistake && `${id}-mistake`].filter(Boolean).join(' ')

    return (
        <div>
            <label htmlFor={id} className="block text-sm font-medium">
                {label}
                {required && <span aria-hidden="true"> (required)</span>}
            </label>
            {children({
                id,
                name,
                className: 'mt-1 block w-full rounded-md border px-3 py-2',
                ...(required && { 'aria-required': true as const }),
                ...(mistake && { 'aria-invalid': true as const }),
                ...(busy && { 'aria-disabled': true as const, readOnly: true as const }),
                ...(described && { 'aria-describedby': described })
            })}
            {help && (
                <p id={`${id}-help`} className="mt-1 text-xs">
                    {help}
                </p>
            )}
            {mistake && (
                <p id={`${id}-mistake`} className="mt-1 text-xs text-red-900">
                    {mistake}
                </p>
            )}
        </div>
    )
}

/** What each kind of field takes, where its control alone does not say. */
const TAKES: Record<string, string> = {
    url: 'An https:// address.',
    number: 'A number.',
    image_ref: 'An image reference, such as registry.example.com/acme/web:v1.4.2.',
    json: 'JSON, such as {"replicas": 2}.'
}

function FieldControl({
    field,
    value,
    mistake,
    busy,
    onChange
}: {
    field: FormField
    value: string
    mistake: string | undefined
    busy: boolean
    onChange: (value: string) => void
}) {
    const takes = field.type === 'datetime' ? `Your time zone, UTC${offsetAt(value)}.` : TAKES[field.type]
    const help = [takes, field.hasDefault && 'Left empty, Grant tries its default.'].filter(Boolean).join(' ')

    return (
        <Control
            id={`field-${field.key}`}
            name={`field:${field.key}`}
            label={field.label}
            required={field.required}
            help={help}
            mistake={mistake}
            busy={busy}
        >
            {(props) => {
                const input = {
                    ...props,
                    value,
                    onChange: (event: { target: { value: string } }) => onChange(event.target.value)
                }

                if (field.type === 'enum') {
                    return (
                        <select {...input}>
                            <option value="">—</option>
                            {field.options.map((option) => (
                                <option key={option} value={option}>
                                    {option}
                                </option>
                            ))}
                        </select>
                    )
                }

                if (field.type === 'json') return <textarea {...input} rows={4} spellCheck={false} />
                // A text may have lines, which an input of one line would drop from what is pasted into it.
                if (field.type === 'text') return <textarea {...input} rows={2} />

                return (
                    <input
                        {...input}
                        type={field.type === 'datetime' ? 'datetime-local' : 'text'}
                        inputMode={
                            field.type === 'number' ? 'decimal' : field.type === 'url' ? 'url' : undefined
                        }
                    />
                )
            }}
        </Control>
    )
}
