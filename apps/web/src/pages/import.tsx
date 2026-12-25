// SPDX-License-Identifier: Apache-2.0
// Importing an export or a template as a new project (04 §17.2, 03 §21.3, 09 D-09.28): paste or open the
// file, check it, name the project, give its placeholders values, read what it would run, then create it
// with the file as its draft. Nothing is published: the draft goes through review and publish (04 D-04.8).

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { type FormEvent, useId, useState } from 'react'
import {
    ApiError,
    type ConfigIssue,
    type ConnectionSummary,
    type ImportCheck,
    type ImportPlaceholder
} from '../api.ts'
import { requireFiniteConfigNumbers } from '../config-json.ts'
import { OrgGate, type PinnedOrganization } from '../org-gate.tsx'
import { Button, ErrorNote, Issues } from '../ui.tsx'

export function ImportProject() {
    return (
        <OrgGate title="Import a project" permission="project.create" wide>
            {(me, organization) =>
                me.permissions.includes('project.configure') ? (
                    <Importer organization={organization} />
                ) : (
                    <p>
                        Your role in this organization can create projects but not write their configuration,
                        which importing does. Ask an owner or admin of the organization to import it.
                    </p>
                )
            }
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
    // The review is of what the values typed make it: changing one, it is read again.
    const [reviewedFor, setReviewedFor] = useState<string | null>(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)
    const shown = checked?.text === text ? checked : null
    const reviewKey = JSON.stringify({ values, chosen })
    const reviewed = reviewedFor === reviewKey
    const refused =
        error instanceof ApiError && Array.isArray(error.body.errors)
            ? (error.body.errors as ConfigIssue[])
            : []

    const check = async () => {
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

            setChecked({ text, envelope, result })
            setSlug(result.project?.slug ?? '')
            setName(result.project?.name ?? '')
            setValues(defaults)
            setReviewedFor(null)
        } catch (caught) {
            setError(caught)
        } finally {
            setBusy(false)
        }
    }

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

    return (
        <div className="space-y-4">
            <label className="block">
                <span className="text-sm font-medium">The export, as JSON</span>
                <textarea
                    aria-label="The export"
                    className="mt-1 h-64 w-full rounded-md border p-3 font-mono text-sm"
                    value={text}
                    onChange={(event) => setText(event.target.value)}
                />
            </label>
            <label className="block text-sm">
                Or open a file:{' '}
                <input
                    type="file"
                    accept=".json,application/json"
                    onChange={(event) => void readFile(event.target.files?.[0])}
                />
            </label>
            <Button onClick={check} disabled={busy || stopped || text.trim() === ''}>
                Check
            </Button>

            {result && result.errors.length > 0 && (
                <section className="space-y-2">
                    <p>This export cannot be imported as it is. Fix it in the file, then check it again.</p>
                    <Issues title="Errors" issues={result.errors} whole="(the export)" />
                    <Issues title="Warnings" issues={result.warnings} whole="(the export)" />
                </section>
            )}

            {result && result.errors.length === 0 && result.risks && (
                <form onSubmit={create} className="space-y-4">
                    {result.metadata && (
                        <p>
                            Template <strong>{result.metadata.name}</strong> {result.metadata.version}:{' '}
                            {result.metadata.description}
                        </p>
                    )}
                    {result.docs?.summary && <p className="text-sm">{result.docs.summary}</p>}
                    <Issues title="Warnings" issues={result.warnings} whole="(the export)" />

                    <section className="space-y-2">
                        <h2 className="text-xl font-semibold">The project</h2>
                        <label className="block">
                            <span className="text-sm font-medium">Name</span>
                            <input
                                className="mt-1 w-full rounded-md border px-3 py-2"
                                value={name}
                                onChange={(event) => setName(event.target.value)}
                            />
                        </label>
                        <label className="block">
                            <span className="text-sm font-medium">Slug</span>
                            <input
                                className="mt-1 w-full rounded-md border px-3 py-2"
                                value={slug}
                                onChange={(event) => setSlug(event.target.value)}
                            />
                        </label>
                    </section>

                    {valuesNeeded.length > 0 && (
                        <section className="space-y-2">
                            <h2 className="text-xl font-semibold">Values</h2>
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
                        <section className="space-y-2">
                            <h2 className="text-xl font-semibold">Connections</h2>
                            <p className="text-sm">
                                Choose which of this organization's connections each one is. One left for
                                later stays as it is in the draft, and publishing reports it until it is
                                chosen.
                            </p>
                            {orgConnections.isError && (
                                <>
                                    <p className="text-sm">
                                        The organization's connections could not be read, so each is left for
                                        later.
                                    </p>
                                    <ErrorNote error={orgConnections.error} />
                                </>
                            )}
                            {connections.map((placeholder) => (
                                <ConnectionField
                                    key={placeholder.name}
                                    placeholder={placeholder}
                                    connections={orgConnections.data ?? []}
                                    value={chosen[placeholder.name] ?? ''}
                                    onValue={(value) =>
                                        setChosen((all) => ({ ...all, [placeholder.name]: value }))
                                    }
                                />
                            ))}
                        </section>
                    )}

                    {result.secrets.length > 0 && (
                        <section className="space-y-1 text-sm">
                            <h2 className="text-xl font-semibold">Set later</h2>
                            <p>
                                Grant cannot store a project's secret values yet. Publishing does not check
                                secrets: actions that use one fail when run until Grant can store it.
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
                    <label className="flex gap-2 text-sm">
                        <input
                            type="checkbox"
                            checked={reviewed}
                            onChange={(event) => setReviewedFor(event.target.checked ? reviewKey : null)}
                        />
                        I read what this configuration runs and who may run it.
                    </label>
                    <Button type="submit" disabled={busy || stopped || !reviewed}>
                        Create the project with this draft
                    </Button>
                </form>
            )}

            <ErrorNote error={error} />
            {refused.length > 0 && <Issues title="What to fix" issues={refused} whole="(the export)" />}
        </div>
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
            <fieldset>
                <legend className="text-sm font-medium">
                    <code>{placeholder.name}</code>
                </legend>
                {placeholder.options.map((option) => (
                    <label key={option} className="flex gap-2 text-sm">
                        <input
                            type="checkbox"
                            checked={chosen.includes(option)}
                            onChange={(event) => toggle(option, event.target.checked)}
                        />
                        {option}
                    </label>
                ))}
                {hint && <p className="text-sm">{hint}</p>}
            </fieldset>
        )
    }

    return (
        <div>
            <label htmlFor={id} className="block text-sm font-medium">
                <code>{placeholder.name}</code>
            </label>
            {placeholder.options ? (
                <select
                    id={id}
                    className="mt-1 w-full rounded-md border px-3 py-2"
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
                    className="mt-1 w-full rounded-md border px-3 py-2"
                    value={value}
                    placeholder={placeholder.example}
                    onChange={(event) => onValue(event.target.value)}
                />
            ) : (
                <input
                    id={id}
                    className="mt-1 w-full rounded-md border px-3 py-2"
                    value={value}
                    placeholder={placeholder.example}
                    onChange={(event) => onValue(event.target.value)}
                />
            )}
            {hint && <p className="text-sm">{hint}</p>}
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
        <section className="space-y-2">
            <h2 className="text-xl font-semibold">What it would run</h2>
            {risks.executors.length === 0 ? (
                <p className="text-sm">No button runs anything.</p>
            ) : (
                <ul className="list-disc pl-6 text-sm">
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
            {risks.hosts.length > 0 && <p className="text-sm">Hosts it calls: {risks.hosts.join(', ')}.</p>}
            {risks.unconfirmed.map(({ action, environment }) => (
                <p key={`${action}@${environment}`} className="text-sm">
                    <strong>{action}</strong> runs in protected {environment} without asking to confirm.
                </p>
            ))}
            {risks.approvers.map(({ scope, id, ...principals }) => (
                <p key={`${scope}:${id}`} className="text-sm">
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
                <p key={`${action}:${input}`} className="text-sm">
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
                <p key={channel} className="text-sm">
                    Channel <strong>{channel}</strong> posts to the URL kept in secret{' '}
                    <code>{fill(secret)}</code>.
                </p>
            ))}
            {risks.hidingRules.map(({ rule, hides }) => (
                <p key={rule} className="text-sm">
                    Rule <strong>{rule}</strong> can hide {hides.join(', ')}.
                </p>
            ))}
        </section>
    )
}

/** A connection placeholder: one of the organization's connections of the kind it asks for, or later. */
function ConnectionField({
    placeholder,
    connections,
    value,
    onValue
}: {
    placeholder: ConnectionPlaceholder
    connections: ConnectionSummary[]
    value: string
    onValue: (value: string) => void
}) {
    const id = useId()
    const fitting = connections.filter(
        (each) => placeholder.connectorKind === undefined || each.kind === placeholder.connectorKind
    )

    return (
        <div className="text-sm">
            <label htmlFor={id} className="font-medium">
                {placeholder.name}
            </label>
            {placeholder.description && <p className="text-gray-600">{placeholder.description}</p>}
            <select
                id={id}
                className="mt-1 w-full rounded-md border px-3 py-2"
                value={value}
                onChange={(event) => onValue(event.target.value)}
            >
                <option value="">Leave for later</option>
                {fitting.map((each) => (
                    <option key={each.id} value={each.id}>
                        {each.name} ({each.kindName})
                    </option>
                ))}
            </select>
            {fitting.length === 0 && (
                <p className="text-gray-600">
                    This organization has no{' '}
                    {placeholder.connectorKind ? `${placeholder.connectorKind} ` : ''}
                    connection yet: leave it for later.
                </p>
            )}
        </div>
    )
}
