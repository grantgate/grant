// SPDX-License-Identifier: Apache-2.0
// An organization's connections (11 §3, 09 D-09.31): every member sees them; owners and admins add, change
// and delete them. The form is drawn from what each connector declares. Secrets are write-only: a value is
// typed once and never shown again, only its fingerprint, which changes when the value does.

import { Button, ErrorIcon, Stamp, type StampProps } from '@grantgate/ui'
import type { Joined, Words } from '@grantgate/words'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams } from '@tanstack/react-router'
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import {
    ApiError,
    type ConnectionFieldSpec,
    type ConnectionTest,
    type ConnectionView,
    type ConnectionWrite,
    type ConnectorKindView,
    type Explained
} from '../api.ts'
import { Dialog } from '../dialog.tsx'
import { HelpBox, HelpButton } from '../help-button.tsx'
import type { HelpTopic } from '../help-topics.ts'
import { currentLocale } from '../i18n.ts'
import { OrgGate, type PinnedOrganization, useAskAgainWhenRefused } from '../org-gate.tsx'
import { Checked, Finding } from '../said.tsx'
import { shownWords } from '../server-words.ts'
import { ErrorNote } from '../ui.tsx'
import { ConnectionLimits, ConnectionLimitsNow } from './connection-limits.tsx'
import { useFocusNext } from './order-buttons.tsx'

const MANAGE = 'org.connections.manage'
/** Each character drawn as a dot, as a password field does (a text area has no `type=password`). */
const MASKED = '[-webkit-text-security:disc]'

const STATUS = {
    pending: 'connections.healthPending',
    ok: 'connections.healthOk',
    degraded: 'connections.healthDegraded',
    error: 'connections.healthError',
    disabled: 'connections.healthDisabled'
} as const satisfies Record<ConnectionView['status'], string>

const HEALTH: Record<ConnectionView['status'], Pick<StampProps, 'tone' | 'glyph'>> = {
    pending: { tone: 'quiet', glyph: 'queue' },
    ok: { tone: 'pass', glyph: 'pass' },
    degraded: { tone: 'wait', glyph: 'block' },
    error: { tone: 'fail', glyph: 'fail' },
    disabled: { tone: 'quiet', glyph: 'stop' }
}

const Health = ({ status }: { status: ConnectionView['status'] }) => {
    const { t } = useTranslation('operate')

    return <Stamp {...HEALTH[status]}>{t(STATUS[status])}</Stamp>
}

/** What is wrong with a field, under it. */
const Fault = ({ id, children }: { id?: string; children: ReactNode }) => (
    <p className="fault" id={id}>
        <ErrorIcon />
        <span>{children}</span>
    </p>
)

/** A connector's help as a sentence among the page's own, in its language where the server names it. */
const told = ({ help, helpWords }: Explained) => shownWords(helpWords, 'message', help).text

/** A connector's help on its own, marked where it is English in a page of another language. */
const helpFor = ({ help, helpWords }: Explained) =>
    help && <Finding issue={{ message: help, words: helpWords }} />

/** Every issue of a refused request, as the server sent them. */
const issuesOf = (error: unknown) =>
    error instanceof ApiError && Array.isArray(error.body.errors)
        ? (error.body.errors as Array<{ pointer?: string; message: string; words?: Words | Joined }>)
        : []

/** A problem's issue for one field, by its pointer (`/config/clientId`, `/secrets/PRIVATE_KEY`). */
const issueAt = (error: unknown, pointer: string) => {
    const issue = issuesOf(error).find((each) => each.pointer === pointer)

    return issue && <Finding issue={issue} />
}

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

const KIND_HELP: Partial<Record<string, HelpTopic>> = {
    github: 'connection.github',
    google_chat: 'connection.googleChat',
    http: 'connection.http'
}

/** The text on a kind of connection; on connections as a whole for one Grant has no text on. */
const helpOf = (kind: string): HelpTopic => KIND_HELP[kind] ?? 'connections'

export function Connections() {
    const { t } = useTranslation('operate')

    return (
        <OrgGate title={t('connections.title')} help="connections" wide>
            {(me, organization) => (
                <ConnectionList organization={organization} manage={me.permissions.includes(MANAGE)} />
            )}
        </OrgGate>
    )
}

function ConnectionList({ organization, manage }: { organization: PinnedOrganization; manage: boolean }) {
    const { t } = useTranslation('operate')
    const { id: org, client, stopped } = organization
    const list = useQuery({
        queryKey: ['connections', org],
        queryFn: () => client.connections(),
        enabled: !stopped
    })

    return (
        <div className="space-y-4">
            <div className="toolbar">
                <p className="lede">{t('connections.lede')}</p>
                {manage && (
                    <Link to="/connections/new" className="btn btn--main">
                        {t('connections.addConnection')}
                    </Link>
                )}
            </div>
            {list.isPending && <p>{t('connections.loading')}</p>}
            <ErrorNote error={list.error} />
            {list.data?.length === 0 && (
                <p>
                    {t('connections.noConnections')}
                    {!manage && t('connections.askOwner')}
                </p>
            )}
            {list.data && list.data.length > 0 && (
                <table className="ledger">
                    <thead>
                        <tr>
                            <th scope="col">{t('connections.connectionColumn')}</th>
                            <th scope="col">{t('connections.healthColumn')}</th>
                            <th scope="col">{t('connections.secretsColumn')}</th>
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
                                    <Limited connection={connection} />
                                </th>
                                <td data-label={t('connections.healthColumn')}>
                                    <Health status={connection.status} />
                                    {connection.statusDetail && (
                                        <span className="ledger__under ledger__free">
                                            <Checked
                                                message={connection.statusDetail}
                                                words={connection.statusWords}
                                            />
                                        </span>
                                    )}
                                </td>
                                <td data-label={t('connections.secretsColumn')}>
                                    <span className="ledger__free">
                                        {connection.secrets.map((secret) => secret.name).join(', ') ||
                                            t('connections.none')}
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

/** The mark of a connection that not every project, or not every environment, may use. */
function Limited({ connection }: { connection: ConnectionView }) {
    const { t } = useTranslation('operate')
    const marks = [
        !connection.everyProject && t('connections.limits.markSome'),
        connection.protectedOnly && t('connections.limits.markProtected')
    ].filter(Boolean)

    return marks.length > 0 && <span className="ledger__under">{marks.join(' · ')}</span>
}

export function NewConnection() {
    const { t } = useTranslation('operate')

    return (
        <OrgGate title={t('connections.addTitle')} permission={MANAGE} wide>
            {(_me, organization) => <Creator organization={organization} />}
        </OrgGate>
    )
}

type Other = { name: string; value: string }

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
                    {issue.pointer ? <code>{issue.pointer}</code> : null} <Finding issue={issue} />
                </li>
            ))}
        </ul>
    )
}

type RowProblem = {
    on: 'name' | 'value'
    key:
        | 'connections.rowNameMissing'
        | 'connections.rowValueMissing'
        | 'connections.rowTaken'
        | 'connections.rowDuplicate'
    name?: string
    row?: number
}

/**
 * What a row of other secrets lacks or clashes with: a value with no name would be dropped, a name with no
 * value refused, and two values under one name (another row's, or a secret with its own field) would leave
 * only one of them.
 */
function rowProblems(others: Other[], taken: ReadonlySet<string>): Array<RowProblem | undefined> {
    const names = others.map((other) => other.name.trim())

    return others.map((other, index) => {
        const name = names[index] as string

        if (other.value !== '' && name === '') {
            return { on: 'name' as const, key: 'connections.rowNameMissing' as const }
        }

        if (name !== '' && other.value === '') {
            return { on: 'value' as const, key: 'connections.rowValueMissing' as const }
        }

        if (name !== '' && taken.has(name)) {
            return { on: 'name' as const, key: 'connections.rowTaken' as const, name }
        }

        if (name !== '' && names.indexOf(name) !== index) {
            return {
                on: 'name' as const,
                key: 'connections.rowDuplicate' as const,
                row: names.indexOf(name) + 1
            }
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
    const { t } = useTranslation('operate')
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const { id: org, client, stopped } = organization
    const askAgain = useAskAgainWhenRefused()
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
    const [fault, setFault] = useState<'formRows' | null>(null)

    // A failed refetch keeps what was read, and so the form and what is typed in it.
    if (kinds.data === undefined) {
        return kinds.isError ? <ErrorNote error={kinds.error} /> : <p>{t('connections.loading')}</p>
    }

    if (!kind?.connection) {
        return <p>{t('connections.noConnectors')}</p>
    }

    const connection = kind.connection
    const ownFault =
        fault === 'formRows'
            ? new ApiError(0, 'form', t('connections.formRows'), t('connections.fixRows'))
            : null

    async function submit(event: FormEvent) {
        event.preventDefault()

        const problems = rowProblems(others, new Set(connection.secrets.map((secret) => secret.name)))

        setRows(problems)

        if (problems.some((problem) => problem !== undefined)) {
            setFault('formRows')
            setError(null)
            return
        }

        setBusy(true)
        setError(null)
        setFault(null)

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
            askAgain(caught)
            setFault(null)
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
            <HelpBox topic={helpOf(kind.kind)} name={kind.name}>
                <SelectField
                    label={t('connections.selectKind')}
                    value={kind.kind}
                    options={offered.map((each) => [each.kind, each.name])}
                    onValue={(value) => {
                        setPicked(value)
                        setTyped({})
                        setSecrets({})
                        setOthers([])
                        setRows([])
                        setError(null)
                        setFault(null)
                    }}
                />
            </HelpBox>
            <TextField
                label={t('connections.name')}
                help={t('connections.nameHelp')}
                value={name}
                onValue={setName}
                problem={issueAt(error, '/name')}
            />
            <Settings fields={connection.fields} typed={typed} onTyped={setTyped} error={error} />
            <section className="space-y-4" data-help="connection.secrets">
                <div className="helphead">
                    <h2 className="h">{t('connections.secrets')}</h2>
                    <HelpButton topic="connection.secrets" name={t('connections.secrets')} />
                </div>
                <p className="help">{t('connections.secretsHelp')}</p>
                {connection.secrets.map((secret) => (
                    <SecretField
                        key={secret.name}
                        label={`${secret.label}${secret.required ? '' : t('connections.optional')}`}
                        help={helpFor(secret)}
                        multiline={secret.multiline}
                        value={secrets[secret.name] ?? ''}
                        onValue={(value) => setSecrets((all) => ({ ...all, [secret.name]: value }))}
                        problem={issueAt(error, `/secrets/${secret.name}`)}
                    />
                ))}
                {connection.otherSecrets && (
                    <OtherSecrets
                        help={told(connection.otherSecrets)}
                        others={others}
                        onOthers={setOthers}
                        problems={rows}
                        onProblems={setRows}
                        taken={new Set(connection.secrets.map((secret) => secret.name))}
                        error={error}
                    />
                )}
            </section>
            <ErrorNote error={ownFault ?? error} />
            <Unplaced error={error} claimed={claimed} />
            <Button type="submit" variant="main" disabled={busy || stopped || name.trim() === ''}>
                {t('connections.addTheConnection')}
            </Button>
        </form>
    )
}

export function ConnectionPage() {
    const { t } = useTranslation('operate')
    const { connection } = useParams({ strict: false }) as { connection: string }

    // The page is headed by the connection's name, which is its editor that reads it.
    const [name, setName] = useState<string>()

    return (
        <OrgGate title={name ?? t('connections.connection')} wide>
            {(me, organization) => (
                <Editor
                    id={connection}
                    organization={organization}
                    manage={me.permissions.includes(MANAGE)}
                    viewer={me.user.id}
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
    viewer,
    onName
}: {
    id: string
    organization: PinnedOrganization
    manage: boolean
    viewer: string
    onName: (name: string | undefined) => void
}) {
    const { t } = useTranslation('operate')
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
        return one.isError ? <ErrorNote error={one.error} /> : <p>{t('connections.loading')}</p>
    }

    const view = one.data
    const kind = kinds.data?.find((each) => each.kind === view.kind)

    return (
        <div className="space-y-4" data-help={helpOf(view.kind)}>
            {one.isError && <ErrorNote error={one.error} />}
            <div className="helphead">
                <p className="statusline">
                    {view.kindName} · <Health status={view.status} />
                    {view.statusDetail && (
                        <>
                            : <Checked message={view.statusDetail} words={view.statusWords} />
                        </>
                    )}
                </p>
                <HelpButton topic={helpOf(view.kind)} name={view.kindName} />
            </div>
            <div className={manage ? 'split split--side' : 'split'}>
                <div>
                    {view.hookUrl && (
                        <Endpoint
                            key={view.id}
                            url={view.hookUrl}
                            service={view.kindName}
                            help={kind?.connection?.endpoint && told(kind.connection.endpoint)}
                        />
                    )}
                    {view.secrets.length > 0 && (
                        <ul className="list-disc pl-6 text-sm">
                            {view.secrets.map((secret) => (
                                <li key={secret.name}>
                                    <Trans
                                        ns="operate"
                                        i18nKey="connections.secretLine"
                                        values={{
                                            name: secret.name,
                                            version: secret.version,
                                            fingerprint: secret.fingerprint,
                                            when: whenText(secret.updatedAt)
                                        }}
                                        components={{ code: <code /> }}
                                    />
                                </li>
                            ))}
                        </ul>
                    )}
                    {manage &&
                        kinds.data === undefined &&
                        (kinds.isError ? (
                            <>
                                <p className="text-sm">{t('connections.formCouldNotLoad')}</p>
                                <ErrorNote error={kinds.error} />
                            </>
                        ) : (
                            <p className="text-sm">{t('connections.loadingForm')}</p>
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
                    {saved && <p role="status">{t('connections.saved')}</p>}
                    {manage && kinds.data !== undefined && !kind?.connection && (
                        <p className="text-sm">{t('connections.kindUnavailable', { kind: view.kindName })}</p>
                    )}
                    {manage ? (
                        <ConnectionLimits
                            key={`limits ${view.id}`}
                            view={view}
                            viewer={viewer}
                            organization={organization}
                            cacheKey={cacheKey}
                        />
                    ) : (
                        <ConnectionLimitsNow view={view} />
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
                        <Deleter
                            view={view}
                            // Until the kind is known, it may be one that projects keep values for.
                            keeps={!kind?.connection || takesProjectSecrets(kind.connection)}
                            organization={organization}
                            cacheKey={cacheKey}
                        />
                    </div>
                )}
            </div>
            <p>
                <Link to="/connections" className="underline">
                    {t('connections.allConnections')}
                </Link>
            </p>
        </div>
    )
}

const whenText = (iso: string) =>
    new Intl.DateTimeFormat(currentLocale() === 'th' ? 'th-TH-u-ca-gregory' : 'en-GB', {
        dateStyle: 'medium',
        timeStyle: 'short'
    }).format(new Date(iso))

/** The address to give the service's app, on the page of a connection the service sends events to. */
function Endpoint({ url, service, help }: { url: string; service: string; help?: string }) {
    const { t } = useTranslation('operate')
    const id = useId()
    const [copied, setCopied] = useState(false)
    const [error, setError] = useState<unknown>(null)
    const [fault, setFault] = useState(false)

    async function copy() {
        setError(null)
        setFault(false)
        setCopied(false)

        try {
            // No clipboard outside https and localhost, and a browser may refuse to write to the one it has.
            await navigator.clipboard.writeText(url)
            setCopied(true)
        } catch {
            setError(null)
            setFault(true)
        }
    }

    return (
        <div className="space-y-1 text-sm">
            <label htmlFor={id} className="label">
                {t('connections.endpointUrl')}
            </label>
            <p className="help">{t('connections.endpointHelp', { service, help: help ?? '' })}</p>
            <div className="flex gap-2">
                <input
                    id={id}
                    className="input font-mono"
                    readOnly
                    value={url}
                    onFocus={(event) => event.target.select()}
                />
                <Button onClick={copy}>{copied ? t('connections.copied') : t('connections.copy')}</Button>
            </div>
            <ErrorNote error={fault ? new Error(t('connections.copyFailed')) : error} />
        </div>
    )
}

/** The settings of a connection as its form shows them. */
const typedOf = (fields: ConnectionFieldSpec[], view: ConnectionView) =>
    Object.fromEntries(fields.map((spec) => [spec.key, shown(view.config[spec.key])]))

/** What the settings form was filled from: a write that changed none of it, such as of limits, is no matter. */
const filledOf = (view: ConnectionView) =>
    JSON.stringify([
        view.name,
        view.config,
        // A secret removed and set again starts at version 1 again: only its fingerprint tells.
        view.secrets.map(({ name, version, fingerprint }) => [name, version, fingerprint])
    ])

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
    const { t } = useTranslation('operate')
    const queryClient = useQueryClient()
    const { id: org, client, stopped } = organization
    const askAgain = useAskAgainWhenRefused()
    const connection = kind.connection as NonNullable<ConnectorKindView['connection']>
    // The version the form was filled from: a change made since is someone else's, and saving is refused.
    const [base, setBase] = useState(() => ({ rowVersion: view.rowVersion, from: filledOf(view) }))
    const version = filledOf(view) === base.from ? view.rowVersion : base.rowVersion
    const [name, setName] = useState(view.name)
    const [typed, setTyped] = useState<Record<string, string>>(() => typedOf(connection.fields, view))
    const [secrets, setSecrets] = useState<Record<string, string>>({})
    const [removed, setRemoved] = useState<string[]>([])
    const [others, setOthers] = useState<Other[]>([])
    const [rows, setRows] = useState<Array<RowProblem | undefined>>([])
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)
    const [fault, setFault] = useState<'formRows' | null>(null)
    // What a change of address would remove, while the person is asked whether to go on.
    const [removing, setRemoving] = useState<{ projects: number; values: number } | null>(null)
    const asks = useRef<HTMLButtonElement>(null)
    const saveButton = useRef<HTMLButtonElement>(null)
    const focusNext = useFocusNext()
    // Each asking starts on the harmless answer, one with other numbers too: they have not been read.
    useEffect(() => {
        if (removing) asks.current?.focus()
    }, [removing])
    const held = new Set(view.secrets.map((secret) => secret.name))
    const declared = new Set(connection.secrets.map((secret) => secret.name))
    const extra = view.secrets.filter((secret) => !declared.has(secret.name))
    const declaredKeys = new Set(connection.fields.map((spec) => spec.key))
    const unshown = new Set(
        connection.fields.filter((spec) => !fits(spec, view.config[spec.key])).map((spec) => spec.key)
    )
    const ownFault =
        fault === 'formRows'
            ? new ApiError(0, 'form', t('connections.formRows'), t('connections.fixRows'))
            : null

    async function submit(event: FormEvent) {
        event.preventDefault()
        onSaved(false)

        const problems = rowProblems(others, new Set([...declared, ...extra.map((secret) => secret.name)]))

        setRows(problems)

        if (problems.some((problem) => problem !== undefined)) {
            setFault('formRows')
            setError(null)
            return
        }

        await save()
    }

    /** `confirmed` says that this many values of projects may be removed, as the person was told. */
    async function save(confirmed?: number) {
        setBusy(true)
        setError(null)
        setFault(null)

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
                secrets: changes,
                ...(confirmed !== undefined && { confirmRemovedProjectSecrets: confirmed })
            }
            const updated = await client.updateConnection(view.id, version, write)

            // A read that started before the save must not put the old connection back.
            await queryClient.cancelQueries({ queryKey: cacheKey })
            queryClient.setQueryData(cacheKey, updated)
            await queryClient.invalidateQueries({ queryKey: ['connections', org] })
            setBase({ rowVersion: updated.rowVersion, from: filledOf(updated) })
            setName(updated.name)
            setTyped(typedOf(connection.fields, updated))
            setSecrets({})
            setRemoved([])
            setOthers([])
            setRows([])
            setRemoving(null)
            // The question is gone from the page: back to what began it.
            if (confirmed !== undefined) focusNext(() => saveButton.current)
            onSaved(true)
        } catch (caught) {
            // Nothing was saved, and going on takes a person's word for what it removes.
            const asked =
                caught instanceof ApiError && caught.code === 'connection.project_secrets'
                    ? (caught.body.projectSecrets as { projects: number; values: number })
                    : null
            setRemoving(asked)

            if (!asked) {
                askAgain(caught)
                setFault(null)
                setError(caught)
                if (confirmed !== undefined) focusNext(() => saveButton.current)
            }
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
            {t('connections.removeSecret', { secret })}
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
            <h2 className="h">{t('connections.changeIt')}</h2>
            {view.rowVersion !== version && (
                <p role="status" className="text-sm">
                    {t('connections.changedElsewhere')}
                </p>
            )}
            <TextField
                label={t('connections.name')}
                value={name}
                onValue={setName}
                problem={issueAt(error, '/name')}
            />
            <Settings
                fields={connection.fields}
                typed={typed}
                onTyped={setTyped}
                error={error}
                unshown={unshown}
            />
            <section className="space-y-4" data-help="connection.secrets">
                <div className="helphead">
                    <h3 className="label">{t('connections.secrets')}</h3>
                    <HelpButton topic="connection.secrets" name={t('connections.secrets')} />
                </div>
                <p className="help">{t('connections.keepSecret')}</p>
                {[
                    ...connection.secrets,
                    ...(connection.otherSecrets
                        ? extra.map((secret) => ({ ...secret, label: secret.name, help: '' }))
                        : [])
                ].map((secret) => (
                    <div key={secret.name}>
                        <SecretField
                            label={`${secret.label}${held.has(secret.name) ? t('connections.setTypeReplace') : ''}`}
                            help={helpFor(secret)}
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
                                <Trans
                                    ns="operate"
                                    i18nKey="connections.extraSecret"
                                    values={{ secret: secret.name, kind: kind.name }}
                                    components={{ code: <code /> }}
                                />
                            </p>
                            {removable(secret.name)}
                            {issueAt(error, `/secrets/${secret.name}`) && (
                                <Fault>{issueAt(error, `/secrets/${secret.name}`)}</Fault>
                            )}
                        </div>
                    ))}
                {connection.otherSecrets && (
                    <OtherSecrets
                        help={told(connection.otherSecrets)}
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
                <p className="text-sm">{t('connections.reloadChange')}</p>
            )}
            <ErrorNote error={ownFault ?? error} />
            <Unplaced error={error} claimed={claimed} />
            <Button ref={saveButton} type="submit" variant="main" disabled={busy || stopped}>
                {t('connections.save')}
            </Button>
            {removing && (
                <Dialog
                    // Another count is another question.
                    key={`${removing.projects} ${removing.values}`}
                    title={t('connections.projectSecretsTitle')}
                    stays={busy}
                    onClose={() => setRemoving(null)}
                    actions={
                        <>
                            <Button ref={asks} disabled={busy} onClick={() => setRemoving(null)}>
                                {t('connections.cancel')}
                            </Button>
                            <Button
                                variant="danger-main"
                                disabled={busy || stopped}
                                onClick={() => void save(removing.values)}
                            >
                                {t('connections.projectSecretsSave')}
                            </Button>
                        </>
                    }
                >
                    <p>{t('connections.projectSecretsBody', removing)}</p>
                </Dialog>
            )}
        </form>
    )
}

const CHECK = {
    ok: 'connections.checkOk',
    warn: 'connections.checkWarn',
    fail: 'connections.checkFail'
} as const satisfies Record<ConnectionTest['checks'][number]['status'], string>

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
    const askAgain = useAskAgainWhenRefused()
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
            askAgain(caught)
            setError(caught)
        } finally {
            setBusy(false)
        }
    }

    const { t } = useTranslation('operate')

    return (
        <section className="space-y-2">
            <h2 className="h">{t('connections.testIt')}</h2>
            <p className="text-sm">{t('connections.testIntro')}</p>
            <Button onClick={run} disabled={busy || stopped}>
                {busy ? t('connections.testing') : t('connections.testConnection')}
            </Button>
            <ErrorNote error={error} />
            {result && !result.recorded && <p className="text-sm">{t('connections.notRecorded')}</p>}
            {result && (
                <div role="status" className="text-sm">
                    <p>
                        {result.status === 'ok'
                            ? t('connections.works')
                            : result.status === 'degraded'
                              ? t('connections.worksProblems')
                              : t('connections.doesNotWork')}
                    </p>
                    <ul className="list-disc pl-6">
                        {result.checks.map((check) => (
                            <li key={check.id}>
                                {t(CHECK[check.status])}:{' '}
                                <Checked message={check.message} words={check.words} />
                            </li>
                        ))}
                    </ul>
                </div>
            )}
        </section>
    )
}

/** Whether projects may keep values of their own for a connection of this kind. */
const takesProjectSecrets = ({
    fields,
    otherSecrets,
    keepsAddresses
}: NonNullable<ConnectorKindView['connection']>) =>
    keepsAddresses === true ||
    (otherSecrets !== undefined && fields.some((field) => field.sendsSecrets?.includes('*')))

function Deleter({
    view,
    keeps,
    organization,
    cacheKey
}: {
    view: ConnectionView
    keeps: boolean
    organization: PinnedOrganization
    cacheKey: readonly unknown[]
}) {
    const { t } = useTranslation('operate')
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const { id: org, client, stopped } = organization
    const askAgain = useAskAgainWhenRefused()
    const [asked, setAsked] = useState(false)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<unknown>(null)
    const ask = useRef<HTMLButtonElement>(null)
    const cancel = useRef<HTMLButtonElement>(null)
    const notice = useId()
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
            await navigate({ to: '/connections', ignoreBlocker: true })
        } catch (caught) {
            askAgain(caught)
            setError(caught)
        } finally {
            setBusy(false)
        }
    }

    return (
        <section className="space-y-2">
            <h2 className="h">{t('connections.deleteIt')}</h2>
            {asked && keeps && <p id={notice}>{t('connections.deleteProjectSecrets')}</p>}
            {asked ? (
                // Cancel stands where "Delete…" was, so that a second press there cannot delete.
                <div key="sure" className="stacked">
                    <Button
                        ref={cancel}
                        aria-describedby={keeps ? notice : undefined}
                        disabled={busy}
                        onClick={() => {
                            setAsked(false)
                            setError(null)
                        }}
                    >
                        {t('connections.cancel')}
                    </Button>
                    <Button
                        variant="danger-main"
                        aria-describedby={keeps ? notice : undefined}
                        onClick={remove}
                        disabled={busy || stopped}
                    >
                        {t('connections.deleteName', { name: view.name })}
                    </Button>
                </div>
            ) : (
                <Button key="ask" ref={ask} variant="danger" onClick={() => setAsked(true)}>
                    {t('connections.delete')}
                </Button>
            )}
            <ErrorNote error={error} />
            {usages.length > 0 && (
                <ul className="list-disc pl-6 text-sm">
                    {usages.map((usage) => (
                        <li key={`${usage.projectId} ${usage.path}`}>
                            <code>{usage.path}</code>{' '}
                            {t('connections.inProject', {
                                project: projectName(usage.projectId)
                            })}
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
    const { t } = useTranslation('operate')

    if (fields.length === 0) {
        return null
    }

    return (
        <section className="space-y-4">
            <h2 className="h">{t('connections.settings')}</h2>
            {fields.map((spec) => {
                const label = `${spec.label}${spec.required ? '' : t('connections.optional')}`
                const value = typed[spec.key] ?? ''
                const onValue = (next: string) => onTyped((all) => ({ ...all, [spec.key]: next }))
                const problem = issueAt(error, `/config/${spec.key}`)

                if (unshown.has(spec.key)) {
                    return (
                        <div key={spec.key} className="text-sm">
                            <p className="font-medium">{label}</p>
                            <p>{t('connections.settingsUnshown')}</p>
                            {problem && <Fault>{problem}</Fault>}
                        </div>
                    )
                }

                // A stored value the connector no longer offers is shown as it is, so choosing another is seen.
                const offered = spec.options ?? []
                const options: Array<[string, string]> = [
                    ['', t('connections.notSet')],
                    ...(value !== '' && !offered.includes(value)
                        ? [[value, t('connections.notOffered', { value })] as [string, string]]
                        : []),
                    ...offered.map((option) => [option, option] as [string, string])
                ]

                return spec.type === 'choice' ? (
                    <SelectField
                        key={spec.key}
                        label={label}
                        help={helpFor(spec)}
                        value={value}
                        options={options}
                        onValue={onValue}
                        problem={problem}
                    />
                ) : (
                    <TextField
                        key={spec.key}
                        label={label}
                        help={
                            spec.type === 'list'
                                ? t('connections.onePerLine', { help: told(spec) })
                                : helpFor(spec)
                        }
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
    const { t } = useTranslation('operate')
    const set = (index: number, change: Partial<Other>) =>
        onOthers(others.map((each, at) => (at === index ? { ...each, ...change } : each)))
    const remove = (index: number) => {
        const left = others.filter((_, at) => at !== index)
        // What was said of a row stays with it, and is said anew: it may name a row that has moved or gone.
        const now = rowProblems(left, taken)
        onProblems(problems.filter((_, at) => at !== index).map((was, at) => (was ? now[at] : undefined)))
        onOthers(left)
    }
    const words = (problem: RowProblem | undefined) =>
        problem
            ? problem.key === 'connections.rowTaken'
                ? t(problem.key, { name: problem.name })
                : problem.key === 'connections.rowDuplicate'
                  ? t(problem.key, { row: problem.row })
                  : t(problem.key)
            : undefined
    const said = (index: number, on: RowProblem['on']) => {
        const problem = problems[index]

        return problem?.on === on ? words(problem) : undefined
    }

    return (
        <div className="space-y-2 text-sm">
            <p>{t('connections.otherSecrets', { help })}</p>
            {others.map((other, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: rows are added and removed only by their buttons
                <div key={index} className="space-y-1">
                    <div className="grid grid-cols-2 gap-2">
                        <TextField
                            label={t('connections.nameRow', { row: index + 1 })}
                            value={other.name}
                            onValue={(name) => set(index, { name })}
                            problem={said(index, 'name') ?? issueAt(error, `/secrets/${other.name.trim()}`)}
                        />
                        <SecretField
                            label={t('connections.valueRow', { row: index + 1 })}
                            value={other.value}
                            onValue={(value) => set(index, { value })}
                            problem={said(index, 'value')}
                        />
                    </div>
                    <Button variant="quiet" size="s" onClick={() => remove(index)}>
                        {t('connections.removeRow', { row: index + 1 })}
                    </Button>
                </div>
            ))}
            <Button variant="quiet" size="s" onClick={() => onOthers([...others, { name: '', value: '' }])}>
                {t('connections.addAnotherSecret')}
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
    help?: ReactNode
    problem?: ReactNode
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
    help?: ReactNode
    example?: string
    multiline?: boolean
    value: string
    onValue: (value: string) => void
    problem?: ReactNode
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
    help?: ReactNode
    multiline?: boolean
    value: string
    disabled?: boolean
    onValue: (value: string) => void
    problem?: ReactNode
}) {
    const { t } = useTranslation('operate')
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
                            {visible
                                ? t('connections.hideSecret', { label })
                                : t('connections.showSecret', { label })}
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
    help?: ReactNode
    value: string
    options: Array<[string, string]>
    onValue: (value: string) => void
    problem?: ReactNode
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
