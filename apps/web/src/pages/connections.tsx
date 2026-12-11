// SPDX-License-Identifier: Apache-2.0
// An organization's connections (11 §3, 09 D-09.31): every member sees them; owners and admins add, change
// and delete them. The form is drawn from what each connector declares. Secrets are write-only: a value is
// typed once and never shown again, only its fingerprint, which changes when the value does.

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams } from '@tanstack/react-router'
import { type FormEvent, useId, useState } from 'react'
import {
    ApiError,
    type ConnectionFieldSpec,
    type ConnectionView,
    type ConnectionWrite,
    type ConnectorKindView
} from '../api.ts'
import { OrgGate, type PinnedOrganization } from '../org-gate.tsx'
import { Button, ErrorNote } from '../ui.tsx'

const MANAGE = 'org.connections.manage'
const field = 'mt-1 w-full rounded-md border px-3 py-2'

const STATUS: Record<ConnectionView['status'], string> = {
    pending: 'not checked yet',
    ok: 'working',
    degraded: 'working, with problems',
    error: 'not working',
    disabled: 'turned off'
}

/** A problem's issue for one field, by its pointer (`/config/clientId`, `/secrets/PRIVATE_KEY`). */
const issueAt = (error: unknown, pointer: string) =>
    error instanceof ApiError && Array.isArray(error.body.errors)
        ? (error.body.errors as Array<{ pointer?: string; message?: string }>).find(
              (issue) => issue.pointer === pointer
          )?.message
        : undefined

/** A setting as the form holds it: text, a list one per line. */
function shown(value: unknown): string {
    if (value === undefined || value === null) {
        return ''
    }

    return Array.isArray(value) ? value.join('\n') : String(value)
}

/** The form's settings as the server takes them; left empty, a setting is left out. */
function configOf(fields: ConnectionFieldSpec[], typed: Record<string, string>): Record<string, unknown> {
    const config: Record<string, unknown> = {}

    for (const spec of fields) {
        const value = (typed[spec.key] ?? '').trim()

        if (value === '') {
            continue
        }

        if (spec.type === 'list') {
            config[spec.key] = value
                .split('\n')
                .map((line) => line.trim())
                .filter((line) => line !== '')
        } else if (spec.type === 'number') {
            // Not a number, it is sent as typed: the server says what it should be.
            config[spec.key] = /^\d+$/.test(value) ? Number(value) : value
        } else {
            config[spec.key] = value
        }
    }

    return config
}

export function Connections() {
    return (
        <OrgGate title="Connections" wide>
            {(me, organization) => (
                <ConnectionList organization={organization} manage={me.permissions.includes(MANAGE)} />
            )}
        </OrgGate>
    )
}

function ConnectionList({ organization, manage }: { organization: PinnedOrganization; manage: boolean }) {
    const { id: org, client, stopped } = organization
    const list = useQuery({
        queryKey: ['connections', org],
        queryFn: () => client.connections(),
        enabled: !stopped
    })

    return (
        <div className="space-y-4">
            <p className="text-sm">
                What Grant reaches other services through: a GitHub App to start workflows, a Google Chat app
                to post cards. Projects choose among them.
            </p>
            {manage && (
                <p>
                    <Link to="/connections/new" className="underline">
                        Add a connection
                    </Link>
                </p>
            )}
            {list.isPending && <p>Loading…</p>}
            <ErrorNote error={list.error} />
            {list.data?.length === 0 && (
                <p>
                    This organization has no connections yet.
                    {!manage && ' Ask an owner or admin of the organization to add one.'}
                </p>
            )}
            {list.data && list.data.length > 0 && (
                <ul className="divide-y rounded-md border">
                    {list.data.map((connection) => (
                        <li key={connection.id} className="p-3">
                            <Link
                                to="/connections/$connection"
                                params={{ connection: connection.id }}
                                className="font-medium underline"
                            >
                                {connection.name}
                            </Link>{' '}
                            <span className="text-sm">
                                {connection.kindName} · {STATUS[connection.status]}
                                {connection.secrets.length > 0 &&
                                    ` · secrets ${connection.secrets.map((secret) => secret.name).join(', ')}`}
                            </span>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    )
}

export function NewConnection() {
    return (
        <OrgGate title="Add a connection" permission={MANAGE} wide>
            {(_me, organization) => <Creator organization={organization} />}
        </OrgGate>
    )
}

function Creator({ organization }: { organization: PinnedOrganization }) {
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const { id: org, client, stopped } = organization
    const kinds = useQuery({
        queryKey: ['connector-kinds', org],
        queryFn: () => client.connectorKinds(),
        enabled: !stopped
    })
    const offered = kinds.data?.filter((each) => each.connection !== null) ?? []
    const [picked, setPicked] = useState<string | null>(null)
    const kind = offered.find((each) => each.kind === picked) ?? offered[0]
    const [name, setName] = useState('')
    const [typed, setTyped] = useState<Record<string, string>>({})
    const [secrets, setSecrets] = useState<Record<string, string>>({})
    const [others, setOthers] = useState<Array<{ name: string; value: string }>>([])
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)

    if (kinds.isPending) {
        return <p>Loading…</p>
    }

    if (kinds.isError || !kind?.connection) {
        return kinds.isError ? (
            <ErrorNote error={kinds.error} />
        ) : (
            <p>This server offers no connectors to set up.</p>
        )
    }

    const connection = kind.connection

    async function submit(event: FormEvent) {
        event.preventDefault()
        setBusy(true)
        setError(null)

        try {
            const written: Record<string, string> = {}

            for (const secret of connection.secrets) {
                if ((secrets[secret.name] ?? '') !== '') {
                    written[secret.name] = secrets[secret.name] as string
                }
            }

            for (const other of others) {
                if (other.name.trim() !== '') {
                    written[other.name.trim()] = other.value
                }
            }

            const created = await client.createConnection({
                kind: kind?.kind as string,
                name,
                config: configOf(connection.fields, typed),
                secrets: written
            })

            await queryClient.invalidateQueries({ queryKey: ['connections', org] })
            await navigate({ to: '/connections/$connection', params: { connection: created.id } })
        } catch (caught) {
            setError(caught)
        } finally {
            setBusy(false)
        }
    }

    return (
        <form onSubmit={submit} className="space-y-4">
            <SelectField
                label="Kind"
                value={kind.kind}
                options={offered.map((each) => [each.kind, each.name])}
                onValue={(value) => {
                    setPicked(value)
                    setTyped({})
                    setSecrets({})
                    setOthers([])
                }}
            />
            <TextField
                label="Name"
                help="How projects will see it, such as GitHub (acme)."
                value={name}
                onValue={setName}
            />
            <Settings fields={connection.fields} typed={typed} onTyped={setTyped} error={error} />
            <section className="space-y-2">
                <h2 className="text-xl font-semibold">Secrets</h2>
                <p className="text-sm">Kept sealed: once saved, a value is never shown again.</p>
                {connection.secrets.map((secret) => (
                    <SecretField
                        key={secret.name}
                        label={`${secret.label}${secret.required ? '' : ' (optional)'}`}
                        help={secret.help}
                        multiline={secret.multiline}
                        value={secrets[secret.name] ?? ''}
                        onValue={(value) => setSecrets((all) => ({ ...all, [secret.name]: value }))}
                        problem={issueAt(error, `/secrets/${secret.name}`)}
                    />
                ))}
                {connection.otherSecrets && (
                    <OtherSecrets help={connection.otherSecrets.help} others={others} onOthers={setOthers} />
                )}
            </section>
            <ErrorNote error={error} />
            <Button type="submit" disabled={busy || stopped || name.trim() === ''}>
                Add the connection
            </Button>
        </form>
    )
}

export function ConnectionPage() {
    const { connection } = useParams({ strict: false }) as { connection: string }

    return (
        <OrgGate title="Connection" wide>
            {(me, organization) => (
                <Editor
                    id={connection}
                    organization={organization}
                    manage={me.permissions.includes(MANAGE)}
                />
            )}
        </OrgGate>
    )
}

function Editor({
    id,
    organization,
    manage
}: {
    id: string
    organization: PinnedOrganization
    manage: boolean
}) {
    const { id: org, client, stopped } = organization
    const one = useQuery({
        queryKey: ['connection', org, id],
        queryFn: () => client.connection(id),
        enabled: !stopped
    })
    const kinds = useQuery({
        queryKey: ['connector-kinds', org],
        queryFn: () => client.connectorKinds(),
        enabled: !stopped && manage
    })

    if (one.isPending) {
        return <p>Loading…</p>
    }

    if (one.isError) {
        return <ErrorNote error={one.error} />
    }

    const view = one.data
    const kind = kinds.data?.find((each) => each.kind === view.kind)

    return (
        <div className="space-y-4">
            <p>
                <strong>{view.name}</strong> · {view.kindName} · {STATUS[view.status]}
                {view.statusDetail && `: ${view.statusDetail}`}
            </p>
            {view.secrets.length > 0 && (
                <ul className="list-disc pl-6 text-sm">
                    {view.secrets.map((secret) => (
                        <li key={secret.name}>
                            Secret <code>{secret.name}</code>: version {secret.version}, fingerprint{' '}
                            <code>{secret.fingerprint}</code>, set{' '}
                            {new Date(secret.updatedAt).toLocaleString()}
                        </li>
                    ))}
                </ul>
            )}
            {manage && kind?.connection && (
                // Keyed by version: a save or another person's change starts the form again from what is stored.
                <Changes key={view.rowVersion} view={view} kind={kind} organization={organization} />
            )}
            {manage && kinds.isSuccess && !kind?.connection && (
                <p className="text-sm">
                    This server no longer offers {view.kindName} connections: it can only be deleted.
                </p>
            )}
            {manage && <Deleter view={view} organization={organization} />}
            <p>
                <Link to="/connections" className="underline">
                    All connections
                </Link>
            </p>
        </div>
    )
}

function Changes({
    view,
    kind,
    organization
}: {
    view: ConnectionView
    kind: ConnectorKindView
    organization: PinnedOrganization
}) {
    const queryClient = useQueryClient()
    const { id: org, client, stopped } = organization
    const connection = kind.connection as NonNullable<ConnectorKindView['connection']>
    const [name, setName] = useState(view.name)
    const [typed, setTyped] = useState<Record<string, string>>(() =>
        Object.fromEntries(connection.fields.map((spec) => [spec.key, shown(view.config[spec.key])]))
    )
    const [secrets, setSecrets] = useState<Record<string, string>>({})
    const [removed, setRemoved] = useState<string[]>([])
    const [others, setOthers] = useState<Array<{ name: string; value: string }>>([])
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)
    const [saved, setSaved] = useState(false)
    const held = new Set(view.secrets.map((secret) => secret.name))
    const declared = new Set(connection.secrets.map((secret) => secret.name))
    const extra = view.secrets.filter((secret) => !declared.has(secret.name))

    async function submit(event: FormEvent) {
        event.preventDefault()
        setBusy(true)
        setError(null)
        setSaved(false)

        try {
            const write: ConnectionWrite = { name, config: configOf(connection.fields, typed), secrets: {} }
            const changes = write.secrets as Record<string, string | null>

            for (const [secret, value] of Object.entries(secrets)) {
                if (value !== '') {
                    changes[secret] = value
                }
            }

            for (const secret of removed) {
                changes[secret] = null
            }

            for (const other of others) {
                if (other.name.trim() !== '') {
                    changes[other.name.trim()] = other.value
                }
            }

            const updated = await client.updateConnection(view.id, view.rowVersion, write)

            queryClient.setQueryData(['connection', org, view.id], updated)
            await queryClient.invalidateQueries({ queryKey: ['connections', org] })
            setSaved(true)
        } catch (caught) {
            setError(caught)
        } finally {
            setBusy(false)
        }
    }

    const toggle = (secret: string) =>
        setRemoved((all) => (all.includes(secret) ? all.filter((each) => each !== secret) : [...all, secret]))

    return (
        <form onSubmit={submit} className="space-y-4">
            <h2 className="text-xl font-semibold">Change it</h2>
            <TextField label="Name" value={name} onValue={setName} problem={issueAt(error, '/name')} />
            <Settings fields={connection.fields} typed={typed} onTyped={setTyped} error={error} />
            <section className="space-y-2">
                <h3 className="font-semibold">Secrets</h3>
                <p className="text-sm">Leave a value empty to keep what is set.</p>
                {[
                    ...connection.secrets,
                    ...extra.map((secret) => ({ ...secret, label: secret.name, help: '' }))
                ].map((secret) => (
                    <div key={secret.name}>
                        <SecretField
                            label={`${secret.label}${held.has(secret.name) ? ' (set: type to replace)' : ''}`}
                            help={secret.help}
                            multiline={'multiline' in secret && secret.multiline}
                            value={secrets[secret.name] ?? ''}
                            onValue={(value) => setSecrets((all) => ({ ...all, [secret.name]: value }))}
                            problem={issueAt(error, `/secrets/${secret.name}`)}
                        />
                        {held.has(secret.name) && !('required' in secret && secret.required) && (
                            <label className="text-sm">
                                <input
                                    type="checkbox"
                                    checked={removed.includes(secret.name)}
                                    onChange={() => toggle(secret.name)}
                                />{' '}
                                Remove {secret.name}
                            </label>
                        )}
                    </div>
                ))}
                {connection.otherSecrets && (
                    <OtherSecrets help={connection.otherSecrets.help} others={others} onOthers={setOthers} />
                )}
            </section>
            {error instanceof ApiError && error.code === 'connection.changed' && (
                <p className="text-sm">Reload the page to see the change, then make yours again.</p>
            )}
            <ErrorNote error={error} />
            {saved && <p role="status">Saved.</p>}
            <Button type="submit" disabled={busy || stopped}>
                Save
            </Button>
        </form>
    )
}

function Deleter({ view, organization }: { view: ConnectionView; organization: PinnedOrganization }) {
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const { id: org, client, stopped } = organization
    const [asked, setAsked] = useState(false)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)
    const usages =
        error instanceof ApiError && Array.isArray(error.body.usages)
            ? (error.body.usages as Array<{ projectId: string; path: string }>)
            : []

    async function remove() {
        setBusy(true)
        setError(null)

        try {
            await client.deleteConnection(view.id)
            await queryClient.invalidateQueries({ queryKey: ['connections', org] })
            await navigate({ to: '/connections' })
        } catch (caught) {
            setError(caught)
        } finally {
            setBusy(false)
        }
    }

    return (
        <section className="space-y-2">
            <h2 className="text-xl font-semibold">Delete it</h2>
            {asked ? (
                <Button onClick={remove} disabled={busy || stopped}>
                    Delete {view.name} and its secrets
                </Button>
            ) : (
                <Button onClick={() => setAsked(true)}>Delete…</Button>
            )}
            <ErrorNote error={error} />
            {usages.length > 0 && (
                <ul className="list-disc pl-6 text-sm">
                    {usages.map((usage) => (
                        <li key={`${usage.projectId} ${usage.path}`}>
                            <code>{usage.path}</code> in project {usage.projectId}
                        </li>
                    ))}
                </ul>
            )}
        </section>
    )
}

function Settings({
    fields,
    typed,
    onTyped,
    error
}: {
    fields: ConnectionFieldSpec[]
    typed: Record<string, string>
    onTyped: (update: (all: Record<string, string>) => Record<string, string>) => void
    error: unknown
}) {
    if (fields.length === 0) {
        return null
    }

    return (
        <section className="space-y-2">
            <h2 className="text-xl font-semibold">Settings</h2>
            {fields.map((spec) => {
                const label = `${spec.label}${spec.required ? '' : ' (optional)'}`
                const value = typed[spec.key] ?? ''
                const onValue = (next: string) => onTyped((all) => ({ ...all, [spec.key]: next }))
                const problem = issueAt(error, `/config/${spec.key}`)

                return spec.type === 'choice' ? (
                    <SelectField
                        key={spec.key}
                        label={label}
                        help={spec.help}
                        value={value}
                        options={[
                            ['', 'Not set'],
                            ...(spec.options ?? []).map((option) => [option, option] as [string, string])
                        ]}
                        onValue={onValue}
                        problem={problem}
                    />
                ) : (
                    <TextField
                        key={spec.key}
                        label={label}
                        help={spec.type === 'list' ? `${spec.help} One per line.` : spec.help}
                        example={spec.example}
                        multiline={spec.type === 'list'}
                        value={value}
                        onValue={onValue}
                        problem={problem}
                    />
                )
            })}
        </section>
    )
}

function OtherSecrets({
    help,
    others,
    onOthers
}: {
    help: string
    others: Array<{ name: string; value: string }>
    onOthers: (others: Array<{ name: string; value: string }>) => void
}) {
    const set = (index: number, change: Partial<{ name: string; value: string }>) =>
        onOthers(others.map((each, at) => (at === index ? { ...each, ...change } : each)))

    return (
        <div className="space-y-2 text-sm">
            <p>Other secrets: {help}</p>
            {others.map((other, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: rows are only added, and edited in place
                <div key={index} className="grid grid-cols-2 gap-2">
                    <TextField
                        label={`Name ${index + 1}`}
                        value={other.name}
                        onValue={(name) => set(index, { name })}
                    />
                    <SecretField
                        label={`Value ${index + 1}`}
                        value={other.value}
                        onValue={(value) => set(index, { value })}
                    />
                </div>
            ))}
            <button
                type="button"
                className="underline"
                onClick={() => onOthers([...others, { name: '', value: '' }])}
            >
                Add another secret
            </button>
        </div>
    )
}

function TextField({
    label,
    help,
    example,
    multiline,
    value,
    onValue,
    problem
}: {
    label: string
    help?: string
    example?: string
    multiline?: boolean
    value: string
    onValue: (value: string) => void
    problem?: string
}) {
    const id = useId()

    return (
        <div className="text-sm">
            <label htmlFor={id} className="font-medium">
                {label}
            </label>
            {help && <p className="text-gray-600">{help}</p>}
            {multiline ? (
                <textarea
                    id={id}
                    className={field}
                    value={value}
                    placeholder={example}
                    onChange={(event) => onValue(event.target.value)}
                />
            ) : (
                <input
                    id={id}
                    className={field}
                    value={value}
                    placeholder={example}
                    onChange={(event) => onValue(event.target.value)}
                />
            )}
            {problem && <p className="text-red-700">{problem}</p>}
        </div>
    )
}

function SecretField({
    label,
    help,
    multiline,
    value,
    onValue,
    problem
}: {
    label: string
    help?: string
    multiline?: boolean
    value: string
    onValue: (value: string) => void
    problem?: string
}) {
    const id = useId()

    return (
        <div className="text-sm">
            <label htmlFor={id} className="font-medium">
                {label}
            </label>
            {help && <p className="text-gray-600">{help}</p>}
            {multiline ? (
                <textarea
                    id={id}
                    className={`${field} font-mono`}
                    value={value}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => onValue(event.target.value)}
                />
            ) : (
                <input
                    id={id}
                    type="password"
                    className={field}
                    value={value}
                    autoComplete="new-password"
                    onChange={(event) => onValue(event.target.value)}
                />
            )}
            {problem && <p className="text-red-700">{problem}</p>}
        </div>
    )
}

function SelectField({
    label,
    help,
    value,
    options,
    onValue,
    problem
}: {
    label: string
    help?: string
    value: string
    options: Array<[string, string]>
    onValue: (value: string) => void
    problem?: string
}) {
    const id = useId()

    return (
        <div className="text-sm">
            <label htmlFor={id} className="font-medium">
                {label}
            </label>
            {help && <p className="text-gray-600">{help}</p>}
            <select id={id} className={field} value={value} onChange={(event) => onValue(event.target.value)}>
                {options.map(([option, text]) => (
                    <option key={option} value={option}>
                        {text}
                    </option>
                ))}
            </select>
            {problem && <p className="text-red-700">{problem}</p>}
        </div>
    )
}
