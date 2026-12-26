// SPDX-License-Identifier: Apache-2.0
// Creating a release by hand (09 §13.4): the form asks for what the published release type asks for, and
// sends it once. What became of it is said on the release's page.

import { useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams } from '@tanstack/react-router'
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { apiFor, type NewRelease } from '../api.ts'
import { OrgGate, type PinnedOrganization, useAskAgainWhenRefused } from '../org-gate.tsx'
import { AccessNote } from '../project-access-note.tsx'
import { Button, ErrorNote, useShown } from '../ui.tsx'
import {
    type Blocked,
    type FormField,
    type FormType,
    fieldsToSend,
    offsetAt,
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

/** The configuration the form was built from, which it keeps until the person reloads it. */
interface Built {
    revisionId: string | null
    types: FormType[]
    slug: string
}

function CreatePage({ project, organization }: { project: string; organization: PinnedOrganization }) {
    const creating = useCreating(project, organization)
    const [built, setBuilt] = useState<Built>()
    // Once shown the form stays, so that what was typed outlasts a change that keeps it from being sent.
    const latest = creating.ready && creating.types.length > 0 ? creating : undefined

    if (!built && latest && latest.blocked === null) {
        setBuilt({ revisionId: latest.revisionId, types: latest.types, slug: latest.slug })
    }

    return (
        <>
            <ProjectNav project={project} current="releases" organization={organization} saysAccess={false} />
            {!creating.ready && creating.waiting && <p>Loading…</p>}
            {!creating.ready && <ErrorNote error={creating.error} />}
            <AccessNote
                access={creating.access}
                unknown="So this page cannot say whether you may create releases."
                besides={creating.ready ? undefined : creating.error}
            />
            {creating.ready && creating.blocked && <WhyNot project={project} blocked={creating.blocked} />}
            {built && (
                <ReleaseForm
                    project={project}
                    slug={built.slug}
                    types={built.types}
                    organization={organization}
                    blocked={!creating.ready || creating.blocked !== null}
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

function ReleaseForm({
    project,
    slug,
    types,
    organization,
    blocked
}: {
    /** As the URL holds it. */
    project: string
    slug: string
    types: FormType[]
    organization: PinnedOrganization
    blocked: boolean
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
    const [mistakes, setMistakes] = useState<Record<string, string>>({})
    const [error, setError] = useState<unknown>(null)
    const type = types.length === 1 ? types[0] : types.find(({ id }) => id === chosen)
    const own = new Map(type?.fields.map(({ key }) => [key, typed.get(`${type.id} ${key}`) ?? '']))

    useEffect(() => {
        if (error) refusal.current?.focus()
    }, [error])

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
            const made = await apiFor(organization.id, organization.viewer).createRelease(project, release)
            const releaseId = made.release.id
            void queryClient.invalidateQueries({ queryKey: ['releases', organization.id] })
            void queryClient.invalidateQueries({ queryKey: ['release', organization.id, releaseId] })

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
            askAgainWhenRefused(caught)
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
                help={types.length === 1 ? undefined : 'Only types that take a release made by hand.'}
            >
                {(props) => (
                    <select
                        {...props}
                        required
                        value={type?.id ?? ''}
                        onChange={(event) => {
                            setChosen(event.target.value)
                            setMistakes({})
                            setError(null)
                        }}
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
                    <input {...props} required value={tag} onChange={(event) => setTag(event.target.value)} />
                )}
            </Control>
            {type?.fields.map((field) => (
                <FieldControl
                    key={`${type.id} ${field.key}`}
                    field={field}
                    value={own.get(field.key) ?? ''}
                    mistake={mistakes[field.key]}
                    onChange={(value) =>
                        setTyped((before) => new Map(before).set(`${type.id} ${field.key}`, value))
                    }
                />
            ))}
            <details>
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
                        <Control key={key} id={key} label={label} help={help}>
                            {(props) => (
                                <input
                                    {...props}
                                    value={more[key]}
                                    onChange={(event) => {
                                        const { value } = event.target
                                        setMore((before) => ({ ...before, [key]: value }))
                                    }}
                                />
                            )}
                        </Control>
                    ))}
                </div>
            </details>
            <div ref={refusal} tabIndex={-1}>
                <ErrorNote error={error} />
            </div>
            <div className="max-w-xs">
                <Button type="submit" disabled={busy || blocked || organization.stopped}>
                    {busy ? 'Creating…' : 'Create release'}
                </Button>
            </div>
        </form>
    )
}

interface ControlProps {
    id: string
    name: string
    className: string
    'aria-required'?: true
    'aria-invalid'?: true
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
    children
}: {
    id: string
    name?: string
    label: string
    required?: boolean
    help?: ReactNode
    mistake?: string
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
    onChange
}: {
    field: FormField
    value: string
    mistake: string | undefined
    onChange: (value: string) => void
}) {
    const takes = field.type === 'datetime' ? `Your time zone, UTC${offsetAt(value)}.` : TAKES[field.type]
    const help = [takes, field.hasDefault && 'Filled in when left empty.'].filter(Boolean).join(' ')

    return (
        <Control
            id={`field-${field.key}`}
            name={`field:${field.key}`}
            label={field.label}
            required={field.required}
            help={help}
            mistake={mistake}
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
