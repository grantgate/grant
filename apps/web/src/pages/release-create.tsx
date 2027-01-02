// SPDX-License-Identifier: Apache-2.0
// Creating a release by hand (09 §13.4): the form asks for what the published release type asks for, and
// sends it once. What became of it is said on the release's page.

import { Button, ErrorIcon, WarnIcon } from '@grantgate/ui'
import type { Words } from '@grantgate/words'
import { useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams } from '@tanstack/react-router'
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { ApiError, apiFor, type NewRelease } from '../api.ts'
import { errorLang, errorWord } from '../error-text.ts'
import { OrgGate, type PinnedOrganization, useAskAgainWhenRefused } from '../org-gate.tsx'
import { AccessNote } from '../project-access-note.tsx'
import { IssueMessage, kept } from '../said.tsx'
import { ErrorNote, useShown } from '../ui.tsx'
import {
    type Blocked,
    type FieldMistake,
    type FormField,
    type FormType,
    fieldsToSend,
    offsetAt,
    stillFits,
    useCreating
} from './release-form.ts'
import { ProjectNotes } from './releases.tsx'

export function CreateRelease() {
    const { project } = useParams({ from: '/projects/$project/releases/new' })
    const { t } = useTranslation('operate')

    return (
        <OrgGate title={t('releases.createTitle')} wide>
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
    const { t } = useTranslation('operate')
    const { t: common } = useTranslation()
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
            <ProjectNotes project={project} organization={organization} saysAccess={false} />
            {!creating.ready && creating.waiting && <p>{common('loading.generic')}</p>}
            {!creating.ready && <ErrorNote error={creating.error} />}
            {!built && latest?.blocked === null && !latest.fresh && <p>{common('loading.generic')}</p>}
            {!built && usable && usable.id === undefined && <p role="alert">{t('releases.notInOrg')}</p>}
            {creating.ready && creating.error && (
                <ErrorNote error={creating.error}>
                    <p>{t('releases.staleConfig')}</p>
                    <Button size="s" busy={creating.asking} onClick={creating.again}>
                        {creating.asking ? t('releases.readingConfig') : t('releases.retryConfig')}
                    </Button>
                </ErrorNote>
            )}
            <AccessNote
                access={creating.access}
                unknown={t('releases.accessUnknown')}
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
    const { t } = useTranslation('operate')
    const configuration = (
        <Link to="/projects/$project" params={{ project }} className="underline">
            {t('releases.configurationLink')}
        </Link>
    )
    const why: Record<Blocked, ReactNode> = {
        forbidden: t('releases.whyForbidden'),
        archived: t('releases.whyArchived'),
        unpublished: (
            <Trans ns="operate" i18nKey="releases.whyUnpublished" values={{ link: configuration }} />
        ),
        no_type: <Trans ns="operate" i18nKey="releases.whyNoType" values={{ link: configuration }} />
    }

    return <p>{why[blocked]}</p>
}

/** What a refusal says of single fields, by key. */
function refusedFields(error: unknown, type: FormType): Record<string, FieldMistake> {
    if (!(error instanceof ApiError)) return {}

    const { issues = [], missing = [] } = (error.body.details ?? {}) as {
        issues?: Array<{ field: string; message: string; words?: Words }>
        missing?: string[]
    }

    if (error.code === 'release.invalid_fields') {
        return Object.fromEntries(
            issues.map(({ field, message, words }) => [field, { key: 'text', text: message, words }])
        )
    }

    if (error.code !== 'release.missing_fields') return {}

    return Object.fromEntries(
        missing.map((key) => [
            key,
            {
                key: 'releases.fieldRequired',
                label: type.fields.find((field) => field.key === key)?.label ?? key
            }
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
    const { t } = useTranslation('operate')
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
    const [mistakes, setMistakes] = useState<Record<string, FieldMistake>>({})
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
        <form ref={form} onSubmit={send} className="form" aria-label={t('releases.formLabel')}>
            <Control
                id="type"
                label={t('releases.releaseType')}
                required
                busy={busy}
                help={types.length === 1 ? undefined : t('releases.onlyManual')}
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
                        {types.length > 1 && <option value="">{t('releases.chooseType')}</option>}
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
                label={t('releases.tag')}
                required
                busy={busy}
                help={
                    type?.pattern && (
                        <Trans
                            ns="operate"
                            i18nKey="releases.patternHelp"
                            values={{
                                pattern: <code>{type.pattern}</code>,
                                syntax: type.syntax === 'regex' ? t('releases.regex') : t('releases.glob')
                            }}
                        />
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
                    // A key such as `constructor` is not a mistake every plain object has.
                    mistake={Object.hasOwn(mistakes, field.key) ? mistakes[field.key] : undefined}
                    busy={busy}
                    onChange={unlessSending((value: string) =>
                        setTyped((before) => new Map(before).set(`${type.id} ${field.key}`, value))
                    )}
                />
            ))}
            <details open={moreOpen} onToggle={(event) => setMoreOpen(event.currentTarget.open)}>
                <summary className="label cursor-pointer">{t('releases.more')}</summary>
                <div className="mt-3 space-y-4">
                    {/* No length caps: a control cuts what is pasted. The server says what is too long. */}
                    {(
                        [
                            ['commit', t('releases.commit'), t('releases.commitHelp')],
                            ['ref', t('releases.branch'), t('releases.branchHelp')],
                            ['url', t('releases.link'), t('releases.linkHelp')]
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
                    <div role="status" className="caution">
                        <p>
                            <WarnIcon />
                            {t('releases.republished')}
                        </p>
                        <Button onClick={reload}>{t('releases.reloadForm')}</Button>
                    </div>
                )}
            </div>
            <Button type="submit" variant="main" size="l" disabled={busy || blocked || organization.stopped}>
                {busy ? t('releases.creating') : t('releases.create')}
            </Button>
        </form>
    )
}

/** Why the release was not made, or that it is not known whether it was. */
function Refusal({ error, slug }: { error: unknown; slug: string }) {
    const { t } = useTranslation('operate')
    if (!error) return null

    // No answer, or the server failed: the release may or may not be there.
    if (!(error instanceof ApiError) || error.status >= 500) {
        return (
            <ErrorNote error={error instanceof ApiError ? error : { message: t('releases.noAnswer') }}>
                <p>{t('releases.refusalUnsure')}</p>
            </ErrorNote>
        )
    }

    const releaseId = (error.body.details as { releaseId?: unknown } | undefined)?.releaseId
    const listed = (Array.isArray(error.body.errors) ? error.body.errors : []) as Array<{
        pointer: string
        message: string
        code?: string
        words?: Words
    }>
    // Where the server's hint is for a request written by hand, this page says what it offers instead.
    const inBrowser: Record<string, string> = {
        'project.archived': t('releases.inBrowserArchived'),
        'release.unknown_type': t('releases.inBrowserUnknownType')
    }
    const hint = inBrowser[error.code]
    const said = hint ? { message: errorWord(error) ?? error.message, hint, lang: errorLang(error) } : error

    return (
        <ErrorNote error={said}>
            {listed.length > 0 && (
                <ul className="list-disc pl-6">
                    {listed.map((issue) => (
                        <li key={`${issue.pointer} ${issue.message}`}>
                            {issue.pointer.slice(1) || t('releases.theRequest')}:{' '}
                            <IssueMessage issue={issue} />
                        </li>
                    ))}
                </ul>
            )}
            {error.code === 'release.exists' && typeof releaseId === 'string' && (
                <p>
                    <Link
                        to="/projects/$project/releases/$releaseId"
                        params={{ project: slug, releaseId }}
                        className="underline"
                    >
                        {t('releases.openExisting')}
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
    mistake?: FieldMistake
    busy?: boolean
    children: (props: ControlProps) => ReactNode
}) {
    const { t } = useTranslation('operate')
    const described = [help && `${id}-help`, mistake && `${id}-mistake`].filter(Boolean).join(' ')

    return (
        <div className="control">
            <label htmlFor={id} className="label">
                {label}
                {required && <span aria-hidden="true"> {t('releases.required')}</span>}
            </label>
            {children({
                id,
                name,
                className: 'input',
                ...(required && { 'aria-required': true as const }),
                ...(mistake && { 'aria-invalid': true as const }),
                ...(busy && { 'aria-disabled': true as const, readOnly: true as const }),
                ...(described && { 'aria-describedby': described })
            })}
            {help && (
                <p id={`${id}-help`} className="help">
                    {help}
                </p>
            )}
            {mistake && (
                <p id={`${id}-mistake`} className="fault">
                    <ErrorIcon />
                    <span>
                        {mistake.key === 'text'
                            ? kept(mistake.words, 'message', mistake.text)
                            : t(mistake.key, { label: mistake.label })}
                    </span>
                </p>
            )}
        </div>
    )
}

/** What each kind of field takes, where its control alone does not say. */
const TAKES = {
    url: 'releases.takesUrl',
    number: 'releases.takesNumber',
    image_ref: 'releases.takesImageRef',
    json: 'releases.takesJson'
} as const

function FieldControl({
    field,
    value,
    mistake,
    busy,
    onChange
}: {
    field: FormField
    value: string
    mistake: FieldMistake | undefined
    busy: boolean
    onChange: (value: string) => void
}) {
    const { t } = useTranslation('operate')
    const takes =
        field.type === 'datetime'
            ? t('releases.timeZone', { offset: offsetAt(value) })
            : TAKES[field.type as keyof typeof TAKES] && t(TAKES[field.type as keyof typeof TAKES])
    const help = [takes, field.hasDefault && t('releases.defaultValue')].filter(Boolean).join(' ')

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
