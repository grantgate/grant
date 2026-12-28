// SPDX-License-Identifier: Apache-2.0
// Importing an export or a template as a new project (04 §17.2, 03 §21.3, 09 D-09.28): paste or open the
// file, check it, name the project, give its placeholders values, read what it would run, then create it
// with the file as its draft. Nothing is published: the draft goes through review and publish (04 D-04.8).

import { TEMPLATE_ID } from '@grantgate/config-model'
import { Button } from '@grantgate/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useSearch } from '@tanstack/react-router'
import { type FormEvent, useEffect, useId, useRef, useState } from 'react'
import {
    ApiError,
    apiFor,
    type ConfigIssue,
    type ConnectionSummary,
    type ImportCheck,
    type ImportPlaceholder
} from '../api.ts'
import { requireFiniteConfigNumbers } from '../config-json.ts'
import { Markdown } from '../markdown.tsx'
import { OrgGate, type PinnedOrganization, useAskAgainOnError } from '../org-gate.tsx'
import { ErrorNote, Issues } from '../ui.tsx'

export interface ImportSearch {
    template?: string
    /** A template id the export schema does not allow, kept to say why it was not opened. */
    templateInvalid?: string
}

/** `?template=` opens the import page with that built-in template's envelope loaded. */
export function readImportSearch(search: Record<string, unknown>): ImportSearch {
    if (typeof search.template !== 'string' || search.template === '') return {}

    return TEMPLATE_ID.test(search.template)
        ? { template: search.template }
        : { templateInvalid: search.template }
}

export function ImportProject() {
    const search = useSearch({ strict: false }) as ImportSearch
    const templateId = search.template
    const invalid = search.templateInvalid

    return (
        <OrgGate
            title="Import a project"
            permission="project.create"
            wide
            ownHeading={templateId !== undefined}
        >
            {(me, organization) => (
                <>
                    {invalid !== undefined && (
                        <p role="alert" className="fault">
                            The template id <code>{invalid}</code> is not one Grant ships. Open{' '}
                            <Link to="/projects" className="underline">
                                Projects
                            </Link>{' '}
                            to choose a template
                            {me.permissions.includes('project.configure') ? ', or import a file below.' : '.'}
                        </p>
                    )}
                    {me.permissions.includes('project.configure') ? (
                        <Importer key={templateId ?? 'plain'} organization={organization} />
                    ) : (
                        <>
                            {templateId !== undefined && <h1 className="title">Import a project</h1>}
                            <p>
                                Your role in this organization can create projects but not write their
                                configuration, which importing does. Ask an owner or admin of the organization
                                to import it.
                            </p>
                        </>
                    )}
                </>
            )}
        </OrgGate>
    )
}

type ValuePlaceholder = Extract<ImportPlaceholder, { type: 'value' }>
type ConnectionPlaceholder = Extract<ImportPlaceholder, { type: 'connection' }>

/** What the person typed for a placeholder, as the import sends it: several emails one per line. */
function bindingOf(placeholder: ValuePlaceholder, typed: string | undefined): string | string[] | null {
    if (placeholder.multiple) {
        const emails = (typed ?? '')
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line !== '')

        return emails.length > 0 ? emails : null
    }

    // Spaces around a pasted value are not part of it.
    const value = (typed ?? '').trim()

    return value === '' ? null : value
}

function Importer({ organization }: { organization: PinnedOrganization }) {
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const search = useSearch({ strict: false }) as ImportSearch
    const templateId = search.template
    const { id: org, client, stopped } = organization
    const [text, setText] = useState('')
    // A check belongs to the text it was made for: edited since, it says nothing about it.
    const [checked, setChecked] = useState<{ text: string; envelope: unknown; result: ImportCheck } | null>(
        null
    )
    const [slug, setSlug] = useState('')
    const [name, setName] = useState('')
    const [values, setValues] = useState<Record<string, string>>({})
    /** The connection chosen for each connection placeholder, by id; none chosen leaves it to bind later. */
    const [chosen, setChosen] = useState<Record<string, string>>({})
    const orgConnections = useQuery({
        queryKey: ['connections', org],
        queryFn: () => client.connections(),
        enabled: !stopped
    })
    const connectorKinds = useQuery({
        queryKey: ['connector-kinds', org],
        queryFn: () => client.connectorKinds(),
        enabled: !stopped
    })
    const connectorName = (kind: string | undefined) =>
        kind === undefined ? '' : (connectorKinds.data?.find((each) => each.kind === kind)?.name ?? kind)
    const template = useQuery({
        queryKey: ['template', org, templateId, organization.viewer],
        queryFn: () => apiFor(org, organization.viewer).template(templateId as string),
        enabled: templateId !== undefined && !stopped
    })
    useAskAgainOnError(template.error)
    const loadedTemplate = useRef<string | null>(null)
    const autoChecked = useRef<string | null>(null)
    const checkSeq = useRef(0)

    useEffect(() => {
        if (!templateId || template.data === undefined || loadedTemplate.current === templateId) return
        loadedTemplate.current = templateId
        setText(JSON.stringify(template.data, null, 2))
    }, [templateId, template.data])
    // The review is of what the values typed make it: changing one, it is read again.
    const [reviewedFor, setReviewedFor] = useState<string | null>(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)
    const [checkFailed, setCheckFailed] = useState(false)
    const shown = checked?.text === text ? checked : null
    const reviewKey = JSON.stringify({ values, chosen })
    const reviewed = reviewedFor === reviewKey
    const refused =
        error instanceof ApiError && Array.isArray(error.body.errors)
            ? (error.body.errors as ConfigIssue[])
            : []

    const check = async () => {
        const seq = ++checkSeq.current
        setBusy(true)
        setError(null)

        try {
            let envelope: unknown

            try {
                envelope = JSON.parse(text)
            } catch (caught) {
                throw new ApiError(
                    0,
                    'json',
                    `The export is not JSON: ${(caught as Error).message}`,
                    'Grant reads exports as JSON for now: export the project or template as JSON.'
                )
            }

            requireFiniteConfigNumbers(envelope)
            const result = await client.checkImport(envelope)
            const defaults: Record<string, string> = {}

            for (const placeholder of result.placeholders) {
                if (placeholder.type === 'value' && placeholder.default !== undefined) {
                    defaults[placeholder.name] = placeholder.default
                }
            }

            // An earlier check that lands now belongs to text the page has moved on from.
            if (seq !== checkSeq.current) return
            setChecked({ text, envelope, result })
            setCheckFailed(false)
            setSlug(result.project?.slug ?? '')
            setName(result.project?.name ?? '')
            setValues(defaults)
            setReviewedFor(null)
        } catch (caught) {
            if (seq !== checkSeq.current) return
            setCheckFailed(true)
            setError(caught)
        } finally {
            if (seq === checkSeq.current) setBusy(false)
        }
    }

    // A template is checked once after it is loaded; the ref stops a second run when its text changes.
    // biome-ignore lint/correctness/useExhaustiveDependencies: `check` changes with every render, and is run once
    useEffect(() => {
        if (!templateId || loadedTemplate.current !== templateId || autoChecked.current === templateId) return
        if (text.trim() === '') return
        autoChecked.current = templateId
        void check()
    }, [templateId, text])

    const create = async (event: FormEvent) => {
        event.preventDefault()

        if (!shown) {
            return
        }

        setBusy(true)
        setError(null)

        try {
            const bindings: Record<string, string | string[] | null> = {}

            for (const placeholder of shown.result.placeholders) {
                if (
                    placeholder.type === 'connection' &&
                    placeholder.uses.length > 0 &&
                    chosen[placeholder.name]
                ) {
                    bindings[placeholder.name] = chosen[placeholder.name] as string
                }

                if (placeholder.type === 'value' && placeholder.uses.length > 0) {
                    // Left at its default, a value is not sent, so the server fills the default itself.
                    if (
                        placeholder.default === undefined ||
                        values[placeholder.name] !== placeholder.default
                    ) {
                        bindings[placeholder.name] = bindingOf(placeholder, values[placeholder.name])
                    }
                }
            }

            const imported = await client.importProject({
                envelope: shown.envelope,
                project: { slug, name },
                bindings,
                reviewedRisks: true
            })

            await queryClient.invalidateQueries({ queryKey: ['projects'] })
            await navigate({
                to: '/projects/$project',
                params: { project: imported.project.slug },
                state: {
                    notice: [
                        `Imported ${imported.project.name} as a draft.`,
                        imported.unboundConnections.length > 0
                            ? 'Publishing it reports the connections still to bind.'
                            : '',
                        imported.secrets.length > 0
                            ? 'Grant cannot store the secrets it names yet, so actions that use them fail when run.'
                            : '',
                        imported.errors.length > 0
                            ? 'Fix what publishing would refuse, then publish it.'
                            : 'Review it, then publish it.'
                    ]
                        .filter((part) => part !== '')
                        .join(' '),
                    ...(imported.errors.length + imported.warnings.length > 0 && {
                        findings: {
                            draftId: imported.draft.id,
                            draftVersion: imported.draft.draftVersion,
                            errors: imported.errors,
                            warnings: imported.warnings
                        }
                    })
                }
            })
        } catch (caught) {
            setError(caught)
        } finally {
            setBusy(false)
        }
    }

    const readFile = async (file: File | undefined) => {
        if (!file) {
            return
        }

        try {
            setText(await file.text())
        } catch (caught) {
            setError(
                new ApiError(
                    0,
                    'file',
                    `${file.name} could not be read: ${(caught as Error).message}`,
                    'Choose the file again, or paste its text instead.'
                )
            )
        }
    }

    const result = shown?.result
    // Only what the document uses: a placeholder it never uses needs nothing.
    const used = result?.placeholders.filter((each) => each.uses.length > 0) ?? []
    const valuesNeeded = used.filter((each): each is ValuePlaceholder => each.type === 'value')
    const connections = used.filter((each): each is ConnectionPlaceholder => each.type === 'connection')
    /** A `${NAME}` among a button's users, as the values typed so far make it. */
    const resolve = (user: string): string[] => {
        const name = /^\s*\$\{([A-Z][A-Z0-9_]*)\}\s*$/.exec(user)?.[1]
        const placeholder = valuesNeeded.find((each) => each.name === name)

        if (!placeholder) {
            return [user]
        }

        const bound = bindingOf(placeholder, values[placeholder.name])

        return bound === null ? [] : Array.isArray(bound) ? bound : [bound]
    }

    /**
     * A value as importing will bind it: a whole `${NAME}` becomes the value typed so far, or else the
     * file's default. Anything else, a `${NAME}` inside other text included, stays as it is: import binds
     * only whole placeholders, so that is what the button will use.
     */
    const fill = (text: string) => {
        const name = /^\s*\$\{([A-Z][A-Z0-9_]*)\}\s*$/.exec(text)?.[1]
        const placeholder = valuesNeeded.find((each) => each.name === name)

        if (!placeholder) {
            return text
        }

        const bound = bindingOf(placeholder, values[placeholder.name])

        return Array.isArray(bound) ? bound.join(', ') : (bound ?? placeholder.default ?? text)
    }

    if (templateId !== undefined && template.isError && template.data === undefined) {
        return (
            <>
                <h1 className="title">Import a project</h1>
                <section className="sections" aria-label="Template">
                    <ErrorNote error={template.error}>
                        <button type="button" className="underline" onClick={() => void template.refetch()}>
                            Try again
                        </button>
                    </ErrorNote>
                    <p>
                        Grant could not read that template. Choose one on{' '}
                        <Link to="/projects" className="underline">
                            Projects
                        </Link>
                        , or use the{' '}
                        <Link to="/import" className="underline">
                            plain import form
                        </Link>
                        .
                    </p>
                </section>
            </>
        )
    }

    const templateReadme = template.data?.docs?.readme
    const notes = result?.docs?.readme ?? templateReadme

    return (
        <>
            {templateId && (
                <h1 className="title">New project from {template.data?.metadata?.name ?? 'a template'}</h1>
            )}
            <div className="sections">
                {templateId && (
                    <section className="sections" aria-label="Template">
                        {template.isPending && <p>Loading template…</p>}
                        <ErrorNote error={template.error}>
                            <button
                                type="button"
                                className="underline"
                                onClick={() => void template.refetch()}
                            >
                                Try again
                            </button>
                        </ErrorNote>
                        {orgConnections.isError && (
                            <p className="help">
                                Grant could not read this organization&apos;s connections, so it cannot say
                                whether the ones this template needs are there.
                            </p>
                        )}
                        <details className="sections">
                            <summary>The template, as JSON</summary>
                            <textarea
                                aria-label="The export"
                                className="input input--code h-64"
                                value={text}
                                onChange={(event) => setText(event.target.value)}
                            />
                        </details>
                    </section>
                )}
                {!templateId && (
                    <>
                        <label className="control">
                            <span className="label">The export, as JSON</span>
                            <textarea
                                aria-label="The export"
                                className="input input--code h-64"
                                value={text}
                                onChange={(event) => setText(event.target.value)}
                            />
                        </label>
                        <label>
                            Or open a file:{' '}
                            <input
                                type="file"
                                accept=".json,application/json"
                                onChange={(event) => {
                                    const chosen = event.target.files?.[0]
                                    // So that the same file, mended on disk, is a change when it is chosen again.
                                    event.target.value = ''
                                    void readFile(chosen)
                                }}
                            />
                        </label>
                    </>
                )}
                {/* A template just checked as loaded needs no Check until it is edited or the check failed. */}
                {(templateId === undefined ||
                    checkFailed ||
                    (result !== undefined && result.errors.length > 0) ||
                    (checked !== null && checked.text !== text)) && (
                    // One button in ink: checking, until there is something checked to create.
                    <Button
                        variant={result?.errors.length === 0 && result.risks ? 'default' : 'main'}
                        onClick={check}
                        disabled={busy || stopped || text.trim() === ''}
                    >
                        Check
                    </Button>
                )}

                {result && result.errors.length > 0 && (
                    <section className="sections">
                        <p>
                            This export cannot be imported as it is. Fix it in the file, then check it again.
                        </p>
                        <Issues title="Errors" issues={result.errors} whole="(the export)" />
                        <Issues title="Warnings" tone="care" issues={result.warnings} whole="(the export)" />
                    </section>
                )}

                {result && result.errors.length === 0 && result.risks && (
                    <form onSubmit={create} className="sections draft">
                        {result.metadata && (
                            <p>
                                Template <strong>{result.metadata.name}</strong> {result.metadata.version}:{' '}
                                {result.metadata.description}
                            </p>
                        )}
                        {result.docs?.summary && <p className="help">{result.docs.summary}</p>}
                        <Issues title="Warnings" tone="care" issues={result.warnings} whole="(the export)" />

                        <section className="sections narrow">
                            <h2 className="h">The project</h2>
                            <label className="control">
                                <span className="label">Name</span>
                                <input
                                    className="input"
                                    value={name}
                                    onChange={(event) => setName(event.target.value)}
                                />
                            </label>
                            <label className="control">
                                <span className="label">Slug</span>
                                <input
                                    className="input"
                                    value={slug}
                                    onChange={(event) => setSlug(event.target.value)}
                                />
                            </label>
                        </section>

                        {valuesNeeded.length > 0 && (
                            <section className="sections narrow">
                                <h2 className="h">Values</h2>
                                {valuesNeeded.map((placeholder) => (
                                    <PlaceholderField
                                        key={placeholder.name}
                                        placeholder={placeholder}
                                        value={values[placeholder.name] ?? ''}
                                        onValue={(value) =>
                                            setValues((all) => ({ ...all, [placeholder.name]: value }))
                                        }
                                    />
                                ))}
                            </section>
                        )}

                        {connections.length > 0 && (
                            <section className="sections narrow">
                                <h2 className="h">Connections</h2>
                                <p className="help">
                                    Choose which of this organization's connections each one is. One left for
                                    later stays as it is in the draft, and publishing reports it until it is
                                    chosen.
                                </p>
                                {orgConnections.isError && (
                                    <>
                                        <p>
                                            {templateId
                                                ? "Grant could not read this organization's connections, so it cannot say whether the ones this template needs are there."
                                                : "The organization's connections could not be read, so each is left for later."}
                                        </p>
                                        <ErrorNote error={orgConnections.error} />
                                    </>
                                )}
                                {connections.map((placeholder) => (
                                    <ConnectionField
                                        key={placeholder.name}
                                        placeholder={placeholder}
                                        kindName={connectorName(placeholder.connectorKind)}
                                        connections={orgConnections.data ?? []}
                                        readFailed={orgConnections.isError}
                                        value={chosen[placeholder.name] ?? ''}
                                        onValue={(value) =>
                                            setChosen((all) => ({ ...all, [placeholder.name]: value }))
                                        }
                                    />
                                ))}
                            </section>
                        )}

                        {result.secrets.length > 0 && (
                            <section className="sections">
                                <h2 className="h">Set later</h2>
                                <p>
                                    Grant cannot store a project's secret values yet. Publishing does not
                                    check secrets: actions that use one fail when run until Grant can store
                                    it.
                                </p>
                                <ul className="list-disc pl-6">
                                    {result.secrets.map((secret) => (
                                        <li key={secret.name}>
                                            Secret <code>{secret.name}</code>
                                            {secret.description && `: ${secret.description}`}
                                        </li>
                                    ))}
                                </ul>
                            </section>
                        )}

                        <Risks risks={result.risks} resolve={resolve} fill={fill} />
                        <label className="check">
                            <input
                                type="checkbox"
                                checked={reviewed}
                                onChange={(event) => setReviewedFor(event.target.checked ? reviewKey : null)}
                            />
                            I read what this configuration runs and who may run it.
                        </label>
                        <Button type="submit" variant="main" disabled={busy || stopped || !reviewed}>
                            Create the project with this draft
                        </Button>
                    </form>
                )}

                <ErrorNote error={error} />
                {refused.length > 0 && <Issues title="What to fix" issues={refused} whole="(the export)" />}
                {notes && (
                    <section className="sections" aria-label={templateId ? 'Template notes' : 'Notes'}>
                        <h2 className="h">{templateId ? 'Template notes' : 'Notes'}</h2>
                        <Markdown text={notes} />
                    </section>
                )}
            </div>
        </>
    )
}

function PlaceholderField({
    placeholder,
    value,
    onValue
}: {
    placeholder: ValuePlaceholder
    value: string
    onValue: (value: string) => void
}) {
    const hint = [
        placeholder.description,
        placeholder.optional ? 'Optional.' : '',
        placeholder.multiple && !placeholder.options
            ? 'One email per line.'
            : placeholder.format === 'email' && !placeholder.multiple
              ? 'An email address.'
              : '',
        placeholder.pattern ? `Expected to match ${placeholder.pattern}.` : ''
    ]
        .filter((part) => part !== '')
        .join(' ')

    const id = useId()

    // Several of a list: one box each; what is ticked is kept one per line, as typed lists are.
    if (placeholder.options && placeholder.multiple) {
        const chosen = value.split('\n').filter((line) => line !== '')
        const toggle = (option: string, on: boolean) =>
            onValue(
                (on ? [...chosen, option] : chosen.filter((each) => each !== option))
                    .filter((each, at, all) => all.indexOf(each) === at)
                    .join('\n')
            )

        return (
            <fieldset className="space-y-1">
                <legend className="label">
                    <code>{placeholder.name}</code>
                </legend>
                {placeholder.options.map((option) => (
                    <label key={option} className="check">
                        <input
                            type="checkbox"
                            checked={chosen.includes(option)}
                            onChange={(event) => toggle(option, event.target.checked)}
                        />
                        {option}
                    </label>
                ))}
                {hint && <p className="help">{hint}</p>}
            </fieldset>
        )
    }

    return (
        <div className="control">
            <label htmlFor={id} className="label">
                <code>{placeholder.name}</code>
            </label>
            {placeholder.options ? (
                <select
                    id={id}
                    className="input"
                    value={value}
                    onChange={(event) => onValue(event.target.value)}
                >
                    <option value="">Choose…</option>
                    {placeholder.options.map((option) => (
                        <option key={option} value={option}>
                            {option}
                        </option>
                    ))}
                </select>
            ) : placeholder.multiple ? (
                <textarea
                    id={id}
                    className="input"
                    value={value}
                    placeholder={placeholder.example}
                    onChange={(event) => onValue(event.target.value)}
                />
            ) : (
                <input
                    id={id}
                    className="input"
                    value={value}
                    placeholder={placeholder.example}
                    onChange={(event) => onValue(event.target.value)}
                />
            )}
            {hint && <p className="help">{hint}</p>}
        </div>
    )
}

/** What the configuration would do, for the person to read before creating it (13 §5.5). */
function Risks({
    risks,
    resolve,
    fill
}: {
    risks: NonNullable<ImportCheck['risks']>
    /** The people a `${NAME}` stands for, with the values typed so far. */
    resolve: (user: string) => string[]
    /** A value as importing will bind it: a whole `${NAME}` filled in, anything else as it is. */
    fill: (text: string) => string
}) {
    /**
     * What a button reaches, its repository as import will bind it: only the trailing ` in <repo>` a
     * workflow target ends with is filled, never text the workflow's own name happens to hold.
     */
    const targetOf = (executor: NonNullable<ImportCheck['risks']>['executors'][number]) => {
        const target = executor.target ?? ''
        const tail = executor.repo ? ` in ${executor.repo}` : null

        return tail && target.endsWith(tail)
            ? `${target.slice(0, -tail.length)} in ${fill(executor.repo as string)}`
            : target
    }

    const runnersOf = (action: string) => {
        const runners = risks.runners.find((each) => each.action === action)

        return runners
            ? [
                  ...runners.roles.map((role) => `role ${role}`),
                  ...runners.users.flatMap(resolve),
                  ...runners.groups.map((group) => `group ${group}`)
              ]
            : []
    }

    return (
        <section className="sections">
            <h2 className="h">What it would run</h2>
            {risks.executors.length === 0 ? (
                <p>No button runs anything.</p>
            ) : (
                <ul className="list-disc pl-6">
                    {risks.executors.map((executor) => (
                        <li key={executor.action}>
                            <strong>{executor.label}</strong>
                            {executor.danger && ' (dangerous)'}: {executor.kind}
                            {executor.target && `, ${targetOf(executor)}`}
                            {executor.environments.length > 0 && ` in ${executor.environments.join(', ')}`}.
                            Who may press it: {runnersOf(executor.action).join(', ') || 'nobody'}.
                        </li>
                    ))}
                </ul>
            )}
            {risks.hosts.length > 0 && <p>Hosts it calls: {risks.hosts.join(', ')}.</p>}
            {risks.unconfirmed.map(({ action, environment }) => (
                <p key={`${action}@${environment}`}>
                    <strong>{action}</strong> runs in protected {environment} without asking to confirm.
                </p>
            ))}
            {risks.approvers.map(({ scope, id, ...principals }) => (
                <p key={`${scope}:${id}`}>
                    Who may approve {scope === 'action' ? 'button' : 'environment'} <strong>{id}</strong>:{' '}
                    {[
                        ...principals.roles.map((role) => `role ${role}`),
                        ...principals.users.flatMap(resolve),
                        ...principals.groups.map((group) => `group ${group}`)
                    ].join(', ') || 'nobody'}
                    .
                </p>
            ))}
            {risks.remoteOptions.map(({ action, input, connection, path }) => (
                <p key={`${action}:${input}`}>
                    Input <strong>{input}</strong> of <strong>{action}</strong> loads its options from{' '}
                    <code>{path}</code>
                    {connection ? (
                        <>
                            {' '}
                            on the host of connection <code>{connection}</code>
                        </>
                    ) : (
                        ' as written'
                    )}
                    .
                </p>
            ))}
            {risks.webhooks.map(({ channel, secret }) => (
                <p key={channel}>
                    Channel <strong>{channel}</strong> posts to the URL kept in secret{' '}
                    <code>{fill(secret)}</code>.
                </p>
            ))}
            {risks.hidingRules.map(({ rule, hides }) => (
                <p key={rule}>
                    Rule <strong>{rule}</strong> can hide {hides.join(', ')}.
                </p>
            ))}
        </section>
    )
}

/** A connection placeholder: one of the organization's connections of the kind it asks for, or later. */
function ConnectionField({
    placeholder,
    kindName,
    connections,
    readFailed,
    value,
    onValue
}: {
    placeholder: ConnectionPlaceholder
    /** The connector's own name when this server knows it. */
    kindName: string
    connections: ConnectionSummary[]
    /** The organization's connections could not be read, so none is not the same as none exists. */
    readFailed: boolean
    value: string
    onValue: (value: string) => void
}) {
    const id = useId()
    const fitting = connections.filter(
        (each) => placeholder.connectorKind === undefined || each.kind === placeholder.connectorKind
    )

    return (
        <div className="control">
            <label htmlFor={id} className="label">
                {placeholder.name}
            </label>
            {placeholder.description && <p className="help">{placeholder.description}</p>}
            <select id={id} className="input" value={value} onChange={(event) => onValue(event.target.value)}>
                <option value="">Leave for later</option>
                {fitting.map((each) => (
                    <option key={each.id} value={each.id}>
                        {each.name} ({each.kindName})
                    </option>
                ))}
            </select>
            {fitting.length === 0 && !readFailed && (
                <p className="help">
                    This organization has no {kindName ? `${kindName} ` : ''}
                    connection yet: leave it for later. Add one on the{' '}
                    <a
                        href="/connections"
                        target="_blank"
                        rel="noopener"
                        className="underline whitespace-nowrap"
                    >
                        Connections
                    </a>{' '}
                    page; what you type here is kept.
                </p>
            )}
        </div>
    )
}
