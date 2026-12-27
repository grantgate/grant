// SPDX-License-Identifier: Apache-2.0
// An organization's connections (11 §3, 09 D-09.31): every member sees them; owners and admins add, change
// and delete them. The form is drawn from what each connector declares. Secrets are write-only: a value is
// typed once and never shown again, only its fingerprint, which changes when the value does.

import { Button, ErrorIcon, Stamp, type StampProps } from '@grantgate/ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams } from '@tanstack/react-router'
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react'
import {
    ApiError,
    type ConnectionFieldSpec,
    type ConnectionTest,
    type ConnectionView,
    type ConnectionWrite,
    type ConnectorKindView
} from '../api.ts'
import { OrgGate, type PinnedOrganization } from '../org-gate.tsx'
import { ErrorNote } from '../ui.tsx'

const MANAGE = 'org.connections.manage'
/** Each character drawn as a dot, as a password field does (a text area has no `type=password`). */
const MASKED = '[-webkit-text-security:disc]'

const STATUS: Record<ConnectionView['status'], string> = {
    pending: 'not checked yet',
    ok: 'working',
    degraded: 'working, with problems',
    error: 'not working',
    disabled: 'turned off'
}

const HEALTH: Record<ConnectionView['status'], Pick<StampProps, 'tone' | 'glyph'>> = {
    pending: { tone: 'quiet', glyph: 'queue' },
    ok: { tone: 'pass', glyph: 'pass' },
    degraded: { tone: 'wait', glyph: 'block' },
    error: { tone: 'fail', glyph: 'fail' },
    disabled: { tone: 'quiet', glyph: 'stop' }
}

const Health = ({ status }: { status: ConnectionView['status'] }) => (
    <Stamp {...HEALTH[status]}>{STATUS[status]}</Stamp>
)

/** What is wrong with a field, under it. */
const Fault = ({ id, children }: { id?: string; children: ReactNode }) => (
    <p className="fault" id={id}>
        <ErrorIcon />
        <span>{children}</span>
    </p>
)

/** A problem's issue for one field, by its pointer (`/config/clientId`, `/secrets/PRIVATE_KEY`). */
const issueAt = (error: unknown, pointer: string) =>
    error instanceof ApiError && Array.isArray(error.body.errors)
        ? (error.body.errors as Array<{ pointer?: string; message?: string }>).find(
              (issue) => issue.pointer === pointer
          )?.message
        : undefined

/**
 * Whether a stored setting is what its field holds (text, a number, a list of text). One that is not, stored
 * through the API before, cannot be shown in the field without changing it.
 */
function fits(spec: ConnectionFieldSpec, value: unknown): boolean {
    if (value === undefined || value === null) {
        return true
    }

    switch (spec.type) {
        case 'number':
            return typeof value === 'number'
        case 'list':
            return Array.isArray(value) && value.every((item) => typeof item === 'string')
        default:
            return typeof value === 'string'
    }
}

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
            // Not a whole number it can send exactly, it is sent as typed: the server says what it should be.
            config[spec.key] =
                /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : value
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
            <div className="toolbar">
                <p className="lede">
                    What Grant reaches other services through: a GitHub App to start workflows, a Google Chat
                    app to post cards. Projects choose among them.
                </p>
                {manage && (
                    <Link to="/connections/new" className="btn btn--main">
                        Add a connection
                    </Link>
                )}
            </div>
            {list.isPending && <p>Loading…</p>}
            <ErrorNote error={list.error} />
            {list.data?.length === 0 && (
                <p>
                    This organization has no connections yet.
                    {!manage && ' Ask an owner or admin of the organization to add one.'}
                </p>
            )}
            {list.data && list.data.length > 0 && (
                <table className="ledger">
                    <thead>
                        <tr>
                            <th scope="col">Connection</th>
                            <th scope="col">Health</th>
                            <th scope="col">Secrets</th>
                        </tr>
                    </thead>
                    <tbody>
                        {list.data.map((connection) => (
                            <tr key={connection.id}>
                                <th scope="row">
                                    <Link
                                        to="/connections/$connection"
                                        params={{ connection: connection.id }}
                                        className="ledger__free underline"
                                    >
                                        {connection.name}
                                    </Link>
                                    <span className="ledger__under">{connection.kindName}</span>
                                </th>
                                <td data-label="Health">
                                    <Health status={connection.status} />
                                    {connection.statusDetail && (
                                        <span className="ledger__under ledger__free">
                                            {connection.statusDetail}
                                        </span>
                                    )}
                                </td>
                                <td data-label="Secrets">
                                    <span className="ledger__free">
                                        {connection.secrets.map((secret) => secret.name).join(', ') || '—'}
                                    </span>
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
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

type Other = { name: string; value: string }

/** Every issue of a refused request, as the server sent them. */
const issuesOf = (error: unknown) =>
    error instanceof ApiError && Array.isArray(error.body.errors)
        ? (error.body.errors as Array<{ pointer?: string; message?: string }>)
        : []

/** The issues no field on the form shows, so none goes unsaid. */
function Unplaced({ error, claimed }: { error: unknown; claimed: ReadonlySet<string> }) {
    const rest = issuesOf(error).filter((issue) => !claimed.has(issue.pointer ?? ''))

    if (rest.length === 0) {
        return null
    }

    return (
        <ul className="list-disc pl-6 text-sm text-fail">
            {rest.map((issue) => (
                <li key={`${issue.pointer} ${issue.message}`}>
                    {issue.pointer ? <code>{issue.pointer}</code> : null} {issue.message}
                </li>
            ))}
        </ul>
    )
}

type RowProblem = { on: 'name' | 'value'; message: string }

/**
 * What a row of other secrets lacks or clashes with: a value with no name would be dropped, a name with no
 * value refused, and two values under one name (another row's, or a secret with its own field) would leave
 * only one of them.
 */
function rowProblems(others: Other[], taken: ReadonlySet<string>): Array<RowProblem | undefined> {
    const names = others.map((other) => other.name.trim())

    return others.map((other, index) => {
        const name = names[index] as string

        const on = (field: RowProblem['on'], message: string) => ({ on: field, message })

        if (other.value !== '' && name === '') {
            return on('name', 'Name it, such as RELEASE_HOOK_URL, or clear its value')
        }

        if (name !== '' && other.value === '') {
            return on('value', 'Give it a value, or clear its name')
        }

        if (name !== '' && taken.has(name)) {
            return on('name', `${name} has its own field above: type its value there`)
        }

        if (name !== '' && names.indexOf(name) !== index) {
            return on('name', `Row ${names.indexOf(name) + 1} has this name too: keep one of them`)
        }

        return undefined
    })
}

/** Other secrets as the server takes them, by name; rows left empty are not sent. */
function othersOf(others: Other[]): Record<string, string> {
    return Object.fromEntries(
        others.filter((other) => other.name.trim() !== '').map((other) => [other.name.trim(), other.value])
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
    const [others, setOthers] = useState<Other[]>([])
    const [rows, setRows] = useState<Array<RowProblem | undefined>>([])
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)

    // A failed refetch keeps what was read, and so the form and what is typed in it.
    if (kinds.data === undefined) {
        return kinds.isError ? <ErrorNote error={kinds.error} /> : <p>Loading…</p>
    }

    if (!kind?.connection) {
        return <p>This server offers no connectors to set up.</p>
    }

    const connection = kind.connection

    async function submit(event: FormEvent) {
        event.preventDefault()

        const problems = rowProblems(others, new Set(connection.secrets.map((secret) => secret.name)))

        setRows(problems)

        if (problems.some((problem) => problem !== undefined)) {
            setError(
                new ApiError(0, 'form', 'Some other secrets are not complete.', 'Fix the rows marked below.')
            )
            return
        }

        setBusy(true)
        setError(null)

        try {
            const written: Record<string, string> = othersOf(others)

            for (const secret of connection.secrets) {
                if ((secrets[secret.name] ?? '') !== '') {
                    written[secret.name] = secrets[secret.name] as string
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

    const claimed = new Set([
        '/name',
        ...connection.fields.map((spec) => `/config/${spec.key}`),
        ...connection.secrets.map((secret) => `/secrets/${secret.name}`),
        ...others.map((other) => `/secrets/${other.name.trim()}`)
    ])

    return (
        <form onSubmit={submit} className="form">
            {kinds.isError && <ErrorNote error={kinds.error} />}
            <SelectField
                label="Kind"
                value={kind.kind}
                options={offered.map((each) => [each.kind, each.name])}
                onValue={(value) => {
                    setPicked(value)
                    setTyped({})
                    setSecrets({})
                    setOthers([])
                    setRows([])
                    setError(null)
                }}
            />
            <TextField
                label="Name"
                help="How projects will see it, such as GitHub (acme)."
                value={name}
                onValue={setName}
                problem={issueAt(error, '/name')}
            />
            <Settings fields={connection.fields} typed={typed} onTyped={setTyped} error={error} />
            <section className="space-y-4">
                <h2 className="h">Secrets</h2>
                <p className="help">Kept sealed: once saved, a value is never shown again.</p>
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
                    <OtherSecrets
                        help={connection.otherSecrets.help}
                        others={others}
                        onOthers={setOthers}
                        problems={rows}
                        onProblems={setRows}
                        taken={new Set(connection.secrets.map((secret) => secret.name))}
                        error={error}
                    />
                )}
            </section>
            <ErrorNote error={error} />
            <Unplaced error={error} claimed={claimed} />
            <Button type="submit" variant="main" disabled={busy || stopped || name.trim() === ''}>
                Add the connection
            </Button>
        </form>
    )
}

export function ConnectionPage() {
    const { connection } = useParams({ strict: false }) as { connection: string }

    // The page is headed by the connection's name, which is its editor that reads it.
    const [name, setName] = useState<string>()

    return (
        <OrgGate title={name ?? 'Connection'} wide>
            {(me, organization) => (
                <Editor
                    id={connection}
                    organization={organization}
                    manage={me.permissions.includes(MANAGE)}
                    onName={setName}
                />
            )}
        </OrgGate>
    )
}

function Editor({
    id,
    organization,
    manage,
    onName
}: {
    id: string
    organization: PinnedOrganization
    manage: boolean
    onName: (name: string | undefined) => void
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
    // The key the page reads, by the id in its address: the server takes any case, the cache does not.
    const cacheKey = ['connection', org, id] as const
    // Kept here, not in the form: the form's fields start again from what was saved, the word stays.
    const [saved, setSaved] = useState(false)
    // Kept here too: a newer version arriving (someone else's save) must not wipe what a test found. Only a
    // save made on this page clears it, since what was tested is no longer what is stored.
    const [tested, setTested] = useState<ConnectionTest | null>(null)
    const onSaved = (done: boolean) => {
        setSaved(done)

        if (done) {
            setTested(null)
        }
    }

    const name = one.data?.name
    useEffect(() => {
        onName(name)

        return () => onName(undefined)
    }, [name, onName])

    // A failed refetch keeps what was read, and so the form and what is typed in it.
    if (one.data === undefined) {
        return one.isError ? <ErrorNote error={one.error} /> : <p>Loading…</p>
    }

    const view = one.data
    const kind = kinds.data?.find((each) => each.kind === view.kind)

    return (
        <div className="space-y-4">
            {one.isError && <ErrorNote error={one.error} />}
            <p className="statusline">
                {view.kindName} · <Health status={view.status} />
                {view.statusDetail && `: ${view.statusDetail}`}
            </p>
            <div className={manage ? 'split split--side' : 'split'}>
                <div>
                    {view.hookUrl && (
                        <Endpoint
                            key={view.id}
                            url={view.hookUrl}
                            service={view.kindName}
                            help={kind?.connection?.endpoint?.help}
                        />
                    )}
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
                    {manage &&
                        kinds.data === undefined &&
                        (kinds.isError ? (
                            <>
                                <p className="text-sm">The form to change it could not be loaded.</p>
                                <ErrorNote error={kinds.error} />
                            </>
                        ) : (
                            <p className="text-sm">Loading the form to change it…</p>
                        ))}
                    {manage && kind?.connection && (
                        <Changes
                            key={view.id}
                            view={view}
                            kind={kind}
                            organization={organization}
                            cacheKey={cacheKey}
                            onSaved={onSaved}
                        />
                    )}
                    {saved && <p role="status">Saved.</p>}
                    {manage && kinds.data !== undefined && !kind?.connection && (
                        <p className="text-sm">
                            This server no longer offers {view.kindName} connections: it can only be deleted.
                        </p>
                    )}
                </div>
                {manage && (
                    <div>
                        <Tester
                            view={view}
                            organization={organization}
                            cacheKey={cacheKey}
                            result={tested}
                            onResult={setTested}
                        />
                        <Deleter view={view} organization={organization} cacheKey={cacheKey} />
                    </div>
                )}
            </div>
            <p>
                <Link to="/connections" className="underline">
                    All connections
                </Link>
            </p>
        </div>
    )
}

/** The address to give the service's app, on the page of a connection the service sends events to. */
function Endpoint({ url, service, help }: { url: string; service: string; help?: string }) {
    const id = useId()
    const [copied, setCopied] = useState(false)
    const [error, setError] = useState<unknown>(null)

    async function copy() {
        setError(null)
        setCopied(false)

        try {
            // No clipboard outside https and localhost, and a browser may refuse to write to the one it has.
            await navigator.clipboard.writeText(url)
            setCopied(true)
        } catch {
            setError(new Error('This page could not copy. Select the URL and copy it yourself.'))
        }
    }

    return (
        <div className="space-y-1 text-sm">
            <label htmlFor={id} className="label">
                Endpoint URL
            </label>
            <p className="help">
                Give this to the {service} app as its endpoint URL: what people do there, such as a button
                press, arrives here. It starts with GRANT_BASE_URL, which has to be an https address that{' '}
                {service} can reach. {help}
            </p>
            <div className="flex gap-2">
                <input
                    id={id}
                    className="input font-mono"
                    readOnly
                    value={url}
                    onFocus={(event) => event.target.select()}
                />
                <Button onClick={copy}>{copied ? 'Copied' : 'Copy'}</Button>
            </div>
            <ErrorNote error={error} />
        </div>
    )
}

/** The settings of a connection as its form shows them. */
const typedOf = (fields: ConnectionFieldSpec[], view: ConnectionView) =>
    Object.fromEntries(fields.map((spec) => [spec.key, shown(view.config[spec.key])]))

function Changes({
    view,
    kind,
    organization,
    cacheKey,
    onSaved
}: {
    view: ConnectionView
    kind: ConnectorKindView
    organization: PinnedOrganization
    cacheKey: readonly unknown[]
    onSaved: (saved: boolean) => void
}) {
    const queryClient = useQueryClient()
    const { id: org, client, stopped } = organization
    const connection = kind.connection as NonNullable<ConnectorKindView['connection']>
    // The version the form was filled from: a change made since is someone else's, and saving is refused.
    const [base, setBase] = useState(view.rowVersion)
    const [name, setName] = useState(view.name)
    const [typed, setTyped] = useState<Record<string, string>>(() => typedOf(connection.fields, view))
    const [secrets, setSecrets] = useState<Record<string, string>>({})
    const [removed, setRemoved] = useState<string[]>([])
    const [others, setOthers] = useState<Other[]>([])
    const [rows, setRows] = useState<Array<RowProblem | undefined>>([])
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)
    const held = new Set(view.secrets.map((secret) => secret.name))
    const declared = new Set(connection.secrets.map((secret) => secret.name))
    const extra = view.secrets.filter((secret) => !declared.has(secret.name))
    const declaredKeys = new Set(connection.fields.map((spec) => spec.key))
    const unshown = new Set(
        connection.fields.filter((spec) => !fits(spec, view.config[spec.key])).map((spec) => spec.key)
    )

    async function submit(event: FormEvent) {
        event.preventDefault()
        onSaved(false)

        const problems = rowProblems(others, new Set([...declared, ...extra.map((secret) => secret.name)]))

        setRows(problems)

        if (problems.some((problem) => problem !== undefined)) {
            setError(
                new ApiError(0, 'form', 'Some other secrets are not complete.', 'Fix the rows marked below.')
            )
            return
        }

        setBusy(true)
        setError(null)

        try {
            const changes: Record<string, string | null> = othersOf(others)

            for (const [secret, value] of Object.entries(secrets)) {
                if (value !== '' && !removed.includes(secret)) {
                    changes[secret] = value
                }
            }

            for (const secret of removed) {
                changes[secret] = null
            }

            const write: ConnectionWrite = {
                name,
                // Settings the connector does not declare (set by a setup flow) are sent back as stored.
                // So are those the form cannot show (stored through the API as another type).
                config: {
                    ...Object.fromEntries(
                        Object.entries(view.config).filter(
                            ([key]) => !declaredKeys.has(key) || unshown.has(key)
                        )
                    ),
                    ...configOf(
                        connection.fields.filter((spec) => !unshown.has(spec.key)),
                        typed
                    )
                },
                secrets: changes
            }
            const updated = await client.updateConnection(view.id, base, write)

            // A read that started before the save must not put the old connection back.
            await queryClient.cancelQueries({ queryKey: cacheKey })
            queryClient.setQueryData(cacheKey, updated)
            await queryClient.invalidateQueries({ queryKey: ['connections', org] })
            setBase(updated.rowVersion)
            setName(updated.name)
            setTyped(typedOf(connection.fields, updated))
            setSecrets({})
            setRemoved([])
            setOthers([])
            setRows([])
            onSaved(true)
        } catch (caught) {
            setError(caught)
        } finally {
            setBusy(false)
        }
    }

    const toggle = (secret: string) => {
        setRemoved((all) => (all.includes(secret) ? all.filter((each) => each !== secret) : [...all, secret]))
        // A value typed for a secret being removed would be dropped: cleared, so what is sent is what shows.
        setSecrets((all) => ({ ...all, [secret]: '' }))
    }
    const removable = (secret: string) => (
        <label className="text-sm">
            <input type="checkbox" checked={removed.includes(secret)} onChange={() => toggle(secret)} />{' '}
            Remove {secret}
        </label>
    )
    const claimed = new Set([
        '/name',
        ...connection.fields.map((spec) => `/config/${spec.key}`),
        ...[...connection.secrets, ...extra].map((secret) => `/secrets/${secret.name}`),
        ...others.map((other) => `/secrets/${other.name.trim()}`)
    ])

    return (
        <form onSubmit={submit} className="form">
            <h2 className="h">Change it</h2>
            {view.rowVersion !== base && (
                <p role="status" className="text-sm">
                    Someone else changed this connection since you opened it. What you typed is kept, but
                    saving it is refused: reload the page to see their change.
                </p>
            )}
            <TextField label="Name" value={name} onValue={setName} problem={issueAt(error, '/name')} />
            <Settings
                fields={connection.fields}
                typed={typed}
                onTyped={setTyped}
                error={error}
                unshown={unshown}
            />
            <section className="space-y-4">
                <h3 className="label">Secrets</h3>
                <p className="help">Leave a value empty to keep what is set.</p>
                {[
                    ...connection.secrets,
                    ...(connection.otherSecrets
                        ? extra.map((secret) => ({ ...secret, label: secret.name, help: '' }))
                        : [])
                ].map((secret) => (
                    <div key={secret.name}>
                        <SecretField
                            label={`${secret.label}${held.has(secret.name) ? ' (set: type to replace)' : ''}`}
                            help={secret.help}
                            multiline={'multiline' in secret && secret.multiline}
                            value={secrets[secret.name] ?? ''}
                            disabled={removed.includes(secret.name)}
                            onValue={(value) => setSecrets((all) => ({ ...all, [secret.name]: value }))}
                            problem={issueAt(error, `/secrets/${secret.name}`)}
                        />
                        {held.has(secret.name) &&
                            !('required' in secret && secret.required) &&
                            removable(secret.name)}
                    </div>
                ))}
                {!connection.otherSecrets &&
                    extra.map((secret) => (
                        // Kept from before: this connector takes no secret by that name, so it can only go.
                        <div key={secret.name} className="text-sm">
                            <p>
                                Secret <code>{secret.name}</code> is not one {kind.name} connections keep.
                            </p>
                            {removable(secret.name)}
                            {issueAt(error, `/secrets/${secret.name}`) && (
                                <Fault>{issueAt(error, `/secrets/${secret.name}`)}</Fault>
                            )}
                        </div>
                    ))}
                {connection.otherSecrets && (
                    <OtherSecrets
                        help={connection.otherSecrets.help}
                        others={others}
                        onOthers={setOthers}
                        problems={rows}
                        onProblems={setRows}
                        taken={new Set([...declared, ...extra.map((secret) => secret.name)])}
                        error={error}
                    />
                )}
            </section>
            {error instanceof ApiError && error.code === 'connection.changed' && (
                <p className="text-sm">Reload the page to see the change, then make yours again.</p>
            )}
            <ErrorNote error={error} />
            <Unplaced error={error} claimed={claimed} />
            <Button type="submit" variant="main" disabled={busy || stopped}>
                Save
            </Button>
        </form>
    )
}

const CHECK: Record<ConnectionTest['checks'][number]['status'], string> = {
    ok: 'OK',
    warn: 'Warning',
    fail: 'Failed'
}

/** Reaches the provider with what is stored and says what works; the connection's status follows. */
function Tester({
    view,
    organization,
    cacheKey,
    result,
    onResult: setResult
}: {
    view: ConnectionView
    organization: PinnedOrganization
    cacheKey: readonly unknown[]
    result: ConnectionTest | null
    onResult: (result: ConnectionTest | null) => void
}) {
    const queryClient = useQueryClient()
    const { id: org, client, stopped } = organization
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)

    async function run() {
        setBusy(true)
        setError(null)
        setResult(null)

        try {
            const tested = await client.testConnection(view.id)

            setResult(tested)

            const current = queryClient.getQueryData<ConnectionView>(cacheKey)

            // Never over a newer one: a save that answered first must stay.
            if (tested.connection && (!current || tested.connection.rowVersion >= current.rowVersion)) {
                await queryClient.cancelQueries({ queryKey: cacheKey })
                queryClient.setQueryData(cacheKey, tested.connection)
            } else {
                await queryClient.invalidateQueries({ queryKey: cacheKey })
            }

            await queryClient.invalidateQueries({ queryKey: ['connections', org] })
        } catch (caught) {
            setError(caught)
        } finally {
            setBusy(false)
        }
    }

    return (
        <section className="space-y-2">
            <h2 className="h">Test it</h2>
            <p className="text-sm">Grant signs in with what is stored and says what works.</p>
            <Button onClick={run} disabled={busy || stopped}>
                {busy ? 'Testing…' : 'Test the connection'}
            </Button>
            <ErrorNote error={error} />
            {result && !result.recorded && (
                <p className="text-sm">
                    The connection changed while it was tested, so this is not recorded as its status: test it
                    again.
                </p>
            )}
            {result && (
                <div role="status" className="text-sm">
                    <p>
                        {result.status === 'ok'
                            ? 'It works.'
                            : result.status === 'degraded'
                              ? 'It works, with problems:'
                              : 'It does not work:'}
                    </p>
                    <ul className="list-disc pl-6">
                        {result.checks.map((check) => (
                            <li key={check.id}>
                                {CHECK[check.status]}: {check.message}
                            </li>
                        ))}
                    </ul>
                </div>
            )}
        </section>
    )
}

function Deleter({
    view,
    organization,
    cacheKey
}: {
    view: ConnectionView
    organization: PinnedOrganization
    cacheKey: readonly unknown[]
}) {
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const { id: org, client, stopped } = organization
    const [asked, setAsked] = useState(false)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)
    const ask = useRef<HTMLButtonElement>(null)
    const cancel = useRef<HTMLButtonElement>(null)
    const wasAsked = useRef(false)

    // The button that had the focus is gone: to the harmless one, and back.
    useEffect(() => {
        if (asked) cancel.current?.focus()
        else if (wasAsked.current) ask.current?.focus()
        wasAsked.current = asked
    }, [asked])

    const usages =
        error instanceof ApiError && Array.isArray(error.body.usages)
            ? (error.body.usages as Array<{ projectId: string; path: string }>)
            : []
    // The projects that still use it, by name: an id says nothing to whoever has to change them.
    const projects = useQuery({
        queryKey: ['projects', org],
        queryFn: () => client.projects(),
        enabled: !stopped && usages.length > 0
    })
    const projectName = (id: string) => {
        const project = projects.data?.find((each) => each.id === id)

        return project ? `${project.name} (${project.slug})` : id
    }

    async function remove() {
        setBusy(true)
        setError(null)

        try {
            await client.deleteConnection(view.id)
            // Gone: going back to its page must not show it from the cache, with a form that saves to nothing.
            queryClient.removeQueries({ queryKey: cacheKey })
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
            <h2 className="h">Delete it</h2>
            {asked ? (
                // Cancel stands where "Delete…" was, so that a second press there cannot delete.
                <div key="sure" className="stacked">
                    <Button
                        ref={cancel}
                        disabled={busy}
                        onClick={() => {
                            setAsked(false)
                            setError(null)
                        }}
                    >
                        Cancel
                    </Button>
                    <Button variant="danger-main" onClick={remove} disabled={busy || stopped}>
                        Delete {view.name} and its secrets
                    </Button>
                </div>
            ) : (
                <Button key="ask" ref={ask} variant="danger" onClick={() => setAsked(true)}>
                    Delete…
                </Button>
            )}
            <ErrorNote error={error} />
            {usages.length > 0 && (
                <ul className="list-disc pl-6 text-sm">
                    {usages.map((usage) => (
                        <li key={`${usage.projectId} ${usage.path}`}>
                            <code>{usage.path}</code> in project {projectName(usage.projectId)}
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
    error,
    unshown = new Set()
}: {
    fields: ConnectionFieldSpec[]
    typed: Record<string, string>
    onTyped: (update: (all: Record<string, string>) => Record<string, string>) => void
    error: unknown
    /** Settings stored as something their field cannot show: kept as they are, not edited here. */
    unshown?: ReadonlySet<string>
}) {
    if (fields.length === 0) {
        return null
    }

    return (
        <section className="space-y-4">
            <h2 className="h">Settings</h2>
            {fields.map((spec) => {
                const label = `${spec.label}${spec.required ? '' : ' (optional)'}`
                const value = typed[spec.key] ?? ''
                const onValue = (next: string) => onTyped((all) => ({ ...all, [spec.key]: next }))
                const problem = issueAt(error, `/config/${spec.key}`)

                if (unshown.has(spec.key)) {
                    return (
                        <div key={spec.key} className="text-sm">
                            <p className="font-medium">{label}</p>
                            <p>
                                Stored as something this form cannot show, so it is kept as it is. Change it
                                through the API.
                            </p>
                            {problem && <Fault>{problem}</Fault>}
                        </div>
                    )
                }

                // A stored value the connector no longer offers is shown as it is, so choosing another is seen.
                const offered = spec.options ?? []
                const options: Array<[string, string]> = [
                    ['', 'Not set'],
                    ...(value !== '' && !offered.includes(value)
                        ? [[value, `${value} (not offered)`] as [string, string]]
                        : []),
                    ...offered.map((option) => [option, option] as [string, string])
                ]

                return spec.type === 'choice' ? (
                    <SelectField
                        key={spec.key}
                        label={label}
                        help={spec.help}
                        value={value}
                        options={options}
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
    onOthers,
    problems,
    onProblems,
    taken,
    error
}: {
    help: string
    others: Other[]
    onOthers: (others: Other[]) => void
    /** What each row lacks, as last checked. */
    problems: Array<RowProblem | undefined>
    onProblems: (problems: Array<RowProblem | undefined>) => void
    /** The names that have their own field. */
    taken: ReadonlySet<string>
    error: unknown
}) {
    const set = (index: number, change: Partial<Other>) =>
        onOthers(others.map((each, at) => (at === index ? { ...each, ...change } : each)))
    const remove = (index: number) => {
        const left = others.filter((_, at) => at !== index)
        // What was said of a row stays with it, and is said anew: it may name a row that has moved or gone.
        const now = rowProblems(left, taken)
        onProblems(problems.filter((_, at) => at !== index).map((was, at) => (was ? now[at] : undefined)))
        onOthers(left)
    }
    const said = (index: number, on: RowProblem['on']) =>
        problems[index]?.on === on ? problems[index]?.message : undefined

    return (
        <div className="space-y-2 text-sm">
            <p>Other secrets: {help}</p>
            {others.map((other, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: rows are added and removed only by their buttons
                <div key={index} className="space-y-1">
                    <div className="grid grid-cols-2 gap-2">
                        <TextField
                            label={`Name ${index + 1}`}
                            value={other.name}
                            onValue={(name) => set(index, { name })}
                            problem={said(index, 'name') ?? issueAt(error, `/secrets/${other.name.trim()}`)}
                        />
                        <SecretField
                            label={`Value ${index + 1}`}
                            value={other.value}
                            onValue={(value) => set(index, { value })}
                            problem={said(index, 'value')}
                        />
                    </div>
                    <Button variant="quiet" size="s" onClick={() => remove(index)}>
                        Remove row {index + 1}
                    </Button>
                </div>
            ))}
            <Button variant="quiet" size="s" onClick={() => onOthers([...others, { name: '', value: '' }])}>
                Add another secret
            </Button>
        </div>
    )
}

/** A field: its label, what helps to fill it, the input, and what is wrong with it, all tied to it. */
function Control({
    label,
    help,
    problem,
    children
}: {
    label: string
    help?: string
    problem?: string
    children: (tied: { id: string; 'aria-invalid'?: true; 'aria-describedby'?: string }) => ReactNode
}) {
    const id = useId()
    const described = [help && `${id}-help`, problem && `${id}-problem`].filter(Boolean).join(' ')

    return (
        <div className="control">
            <label htmlFor={id} className="label">
                {label}
            </label>
            {help && (
                <p className="help" id={`${id}-help`}>
                    {help}
                </p>
            )}
            {children({
                id,
                'aria-invalid': problem ? true : undefined,
                'aria-describedby': described || undefined
            })}
            {problem && <Fault id={`${id}-problem`}>{problem}</Fault>}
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
    return (
        <Control label={label} help={help} problem={problem}>
            {(tied) =>
                multiline ? (
                    <textarea
                        {...tied}
                        className="input"
                        value={value}
                        placeholder={example}
                        onChange={(event) => onValue(event.target.value)}
                    />
                ) : (
                    <input
                        {...tied}
                        className="input"
                        value={value}
                        placeholder={example}
                        onChange={(event) => onValue(event.target.value)}
                    />
                )
            }
        </Control>
    )
}

function SecretField({
    label,
    help,
    multiline,
    value,
    disabled,
    onValue,
    problem
}: {
    label: string
    help?: string
    multiline?: boolean
    value: string
    disabled?: boolean
    onValue: (value: string) => void
    problem?: string
}) {
    // A key pasted in is masked like a password until asked for, so it is not on screen or in a screenshot.
    const [visible, setVisible] = useState(false)

    return (
        <Control label={label} help={help} problem={problem}>
            {(tied) =>
                multiline ? (
                    <>
                        <textarea
                            {...tied}
                            className={`input font-mono ${visible ? '' : MASKED}`}
                            value={value}
                            disabled={disabled}
                            autoComplete="off"
                            spellCheck={false}
                            onChange={(event) => onValue(event.target.value)}
                        />
                        <button
                            type="button"
                            className="justify-self-start underline"
                            onClick={() => setVisible((shown) => !shown)}
                        >
                            {visible ? `Hide ${label}` : `Show ${label}`}
                        </button>
                    </>
                ) : (
                    <input
                        {...tied}
                        type="password"
                        className="input"
                        value={value}
                        disabled={disabled}
                        autoComplete="new-password"
                        onChange={(event) => onValue(event.target.value)}
                    />
                )
            }
        </Control>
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
    return (
        <Control label={label} help={help} problem={problem}>
            {(tied) => (
                <select
                    {...tied}
                    className="input"
                    value={value}
                    onChange={(event) => onValue(event.target.value)}
                >
                    {options.map(([option, text]) => (
                        <option key={option} value={option}>
                            {text}
                        </option>
                    ))}
                </select>
            )}
        </Control>
    )
}
