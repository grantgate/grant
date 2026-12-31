// SPDX-License-Identifier: Apache-2.0
// The request a preview shows (US-024): made as the dispatch job makes it, and read from the connector by its
// `preview`. The connector is given a context that can reach no provider and opens no secret, and nothing of
// the request is logged.

import {
    type Action,
    connectionRefusal,
    type Environment,
    EXECUTOR_CAPABILITIES,
    type ProjectConfig
} from '@grantgate/config-model'
import { readChecklist } from '@grantgate/connector-manual'
import {
    type ConnectorContext,
    ConnectorError,
    type ConnectorModule,
    checkUrl,
    classNameOf,
    type DispatchPreview,
    MASK,
    type PrivateAllowlist
} from '@grantgate/connector-sdk'
import {
    type CalendarState,
    type Clock,
    type DeploymentRun,
    type ReleaseRecord,
    storedText
} from '@grantgate/core'
import type { ConnectionRow, ConnectionStore, ProjectRow, ProjectSecretStore } from '@grantgate/db'
import { keepsProjectSecrets } from './connection-form.ts'
import { memoryKv } from './connector-runtime.ts'
import { CONNECTORS, type ConnectorRegistry, MODULES, orgConnectionOf } from './connectors.ts'
import { NO_ID } from './dry-run-sample.ts'
import { buildDispatchRequest, type DispatchFacts, renderChecklist } from './run-dispatch-request.ts'

/** Of a request body, as much as is answered. */
const MAX_ANSWERED_BODY = 256 * 1024
/** As a run keeps its reason. */
const MAX_STORED_REASON = 2000

export interface PreviewPorts {
    store: Pick<ConnectionStore, 'getConnection'> & Pick<ProjectSecretStore, 'listProjectSecrets'>
    clock: Clock
    /** GRANT_BASE_URL. */
    baseUrl: string
    /** GRANT_EGRESS_ALLOW_PRIVATE, for what the guard of outgoing requests says without a lookup. */
    privateAccess: PrivateAllowlist
    modules?: ReadonlyMap<string, ConnectorModule> | undefined
    /** What each kind of connection can run, as the dispatch preflight reads it. */
    registry?: ConnectorRegistry | undefined
    log?: { error(fields: object, message: string): void } | undefined
}

/** What the run being tried would be made of. */
export interface RequestFacts {
    project: ProjectRow
    config: ProjectConfig
    action: Action
    environment: Environment | null
    release: ReleaseRecord
    /** The release's runs that count; none for a made-up release. */
    deploymentRuns: readonly DeploymentRun[]
    /** The person asking, as templates name them. */
    person: DispatchFacts['actor']
    calendar: CalendarState
    now: Date
    inputs: DispatchFacts['snapshot']['admission']['inputs']
    reason: string | undefined
    /** As many as a start would ask: the request names that many stand-in approvers. */
    approvals: number
}

export interface Previewed {
    request:
        | (DispatchPreview['request'] & { bodyCut?: boolean })
        | { instructions: string; items: { id: string; text: string }[] }
        | null
    /** Why there is no request. */
    requestError?: string
    grantContext?: Record<string, unknown>
    secrets: { name: string; set: boolean }[]
    notes: string[]
    /** Why a send would fail for its connection or for where it goes: said as checks, not answered here. */
    blocked: string[]
}

export const noRequest = (requestError: string, blocked: string[] = []): Previewed => ({
    request: null,
    requestError,
    secrets: [],
    notes: [],
    blocked
})

/** What the guard of outgoing requests says of an address before its name is looked up (13 §7.1). */
function guarded(url: string, privateAccess: PrivateAllowlist): { refused?: string; note?: string } {
    try {
        // With no range allowed, no name can turn out to be one that may be called over http.
        const resolves = privateAccess.cidrs.length > 0
        const { host, literal } = checkUrl(url, { privateAccess }, { resolves })

        return literal
            ? {}
            : {
                  note: `\`${host}\` is looked up only when the run is sent, and refused then if it leads to an address Grant does not call.`
              }
    } catch (error) {
        if (!(error instanceof ConnectorError)) throw error
        const { hint } = error.options

        return { refused: `Grant would not send this: ${error.message}${hint ? ` ${hint}` : ''}` }
    }
}

export interface JudgedConnection {
    connection: ConnectionRow | null
    /** Why a run would not be sent, as far as the connection alone tells. */
    problems: string[]
    /** Why no request can be made with it at all: one of `problems`. */
    unusable?: string
}

/**
 * The action's connection, judged by what it is and holds, as the preflight and the send find it (09 §8.4):
 * there, on, one this project may use for this environment, of a kind that runs the action, with the secrets
 * its connector always needs, and with an address of its own that Grant may call. No request is needed for any
 * of it.
 */
export async function connectionOf(
    { action, project, environment }: Pick<RequestFacts, 'action' | 'project' | 'environment'>,
    ports: Pick<PreviewPorts, 'store' | 'registry' | 'modules' | 'privateAccess'>
): Promise<JudgedConnection> {
    const { orgId } = project
    const { kind, connection: id } = action.executor
    if (!id && !EXECUTOR_CAPABILITIES[kind].connection) return { connection: null, problems: [] }
    const connection = (id && (await ports.store.getConnection({ orgId }, id))) || null
    const unusable = (why: string, others: string[] = []) => ({
        connection,
        problems: [...others, why],
        unusable: why
    })

    if (!connection)
        return unusable('The action has no connection, or it is gone. Choose one for the action.')
    const off =
        connection.status === 'disabled'
            ? [`The connection \`${connection.name}\` is turned off, so a run would not be sent. Turn it on.`]
            : []
    const limited = connectionRefusal(connection, project.id, environment)
    if (limited === 'project_not_allowed') {
        off.push(
            `This project may not use the connection \`${connection.name}\`, so a run would not be sent. Ask an owner or admin of the organization to allow the project.`
        )
    } else if (limited === 'environment_not_protected') {
        off.push(
            `The connection \`${connection.name}\` sends only to protected environments, and this is not one, so a run would not be sent. Run it in a protected environment, or ask an owner or admin of the organization to change the connection.`
        )
    }

    if (!orgConnectionOf(connection.kind, ports.registry ?? CONNECTORS).executorKinds?.includes(kind)) {
        return unusable(
            `The connection \`${connection.name}\` cannot run \`${kind}\`. Choose another connection for the action.`,
            off
        )
    }

    const manifest = (ports.modules ?? MODULES).get(connection.kind)?.manifest?.connection
    const set = new Set(connection.secrets.map(({ name }) => name))
    const missing = (manifest?.secrets ?? []).filter(({ name, required }) => required && !set.has(name))
    // The fields that secrets are sent to are where the requests go.
    const refused = (manifest?.fields ?? []).flatMap(({ key, type, sendsSecrets }) => {
        const address = connection.config[key]
        if (type !== 'url' || !sendsSecrets || typeof address !== 'string' || address === '') return []
        const why = guarded(address, ports.privateAccess).refused

        return why ? [why] : []
    })
    const lacking =
        missing.length > 0
            ? [
                  lacks(
                      connection,
                      missing.map(({ name }) => name)
                  )
              ]
            : ([] as string[])

    return { connection, problems: [...off, ...lacking, ...refused] }
}

const lacks = ({ name }: ConnectionRow, secrets: readonly string[]) =>
    `The connection \`${name}\` has no secret ${secrets.join(', ')}, so a send would fail. Set it on the connection’s page.`

const lacksBoth = ({ name }: ConnectionRow, secrets: readonly string[]) =>
    `Neither the project nor the connection \`${name}\` has a secret ${secrets.join(', ')}, so a send would fail. Set it on the project’s Secrets page or the connection’s page.`

/** Headers of a request that is not one of the connector's own making (13 §7.1). */
const ADDED_ON_THE_WAY = 'Headers added on the way, such as `user-agent` and `content-length`, are not shown.'

/** Answers nothing but its own refusals: a preview that reaches for one of these is a fault. */
const refused = async (): Promise<never> => {
    throw new Error('A preview sends, signs and keeps nothing.')
}
const silent = () => {}

/** What a connector is given to preview with: it can reach no provider and opens no secret. */
function sealedContext(connection: ConnectionRow, ports: PreviewPorts): ConnectorContext {
    const baseUrl = ports.baseUrl.replace(/\/+$/, '')
    const { id, orgId, kind, name, config } = connection

    return {
        connection: { id, orgId, kind, name, config },
        http: refused,
        secrets: { get: async () => MASK, getOptional: async () => undefined },
        // Its own, so that nothing a preview does is kept, and no token kept by Grant is within reach.
        kv: memoryKv(ports.clock),
        log: { debug: silent, info: silent, warn: silent, error: silent },
        clock: ports.clock,
        crypto: {
            normalizePrivateKey: () => MASK,
            readPrivateKey: () => ({ pem: MASK }),
            signJwtRs256: refused,
            hmacSha256: refused,
            timingSafeEqual: () => false
        },
        signal: new AbortController().signal,
        baseUrl,
        hookUrl: `${baseUrl}/hooks/${connection.id}`
    }
}

/** The start of a text that is at most `limit` bytes, with no character cut in two. */
function startOf(text: string, limit: number) {
    const bytes = new TextEncoder().encode(text)
    if (bytes.length <= limit) return undefined

    return new TextDecoder().decode(bytes.subarray(0, limit), { stream: true })
}

/** The request the run's executor would send, or why there is none. */
export async function requestOf(tried: RequestFacts, ports: PreviewPorts): Promise<Previewed> {
    const { project, config, action, environment, release, person, calendar, now, inputs, reason } = tried
    const { deploymentRuns } = tried
    const { kind } = action.executor
    // Who will approve is not known yet, and a template may name them.
    const approvers = Array.from({ length: tried.approvals }, (_, at) => ({
        name: `Approver ${at + 1}`,
        email: `approver-${at + 1}@example.invalid`
    }))
    const facts: DispatchFacts = {
        run: { id: NO_ID, number: 0 },
        snapshot: {
            config,
            action,
            environment,
            admission: {
                inputs,
                reason: reason ? storedText(reason, MAX_STORED_REASON) : null
            }
        },
        project,
        release,
        deploymentRuns,
        calendar,
        now,
        source: 'web',
        actor: person,
        approvers,
        attempt: 1,
        baseUrl: ports.baseUrl
    }
    const standIns = [
        ...(approvers.length > 0
            ? ['The approvers are stand-ins, one for each approval the run needs.']
            : []),
        'The run’s id, number and link are stand-ins: a run has its own once it is started.'
    ]
    const { connection, problems, unusable } = await connectionOf(tried, ports)
    const blocked = [...problems]
    const none = (why: string) => noRequest(why, blocked)

    if (kind === 'manual.checklist') {
        const read = readChecklist(action.executor.config)
        if (!read.ok) return none(`The checklist of the action cannot be used: ${read.problem}.`)
        const built = renderChecklist(facts, read.checklist)
        if (!built.ok) return none(`${built.problem}. Correct the action.`)

        return {
            request: {
                instructions: built.text.instructions,
                items: read.checklist.items.map(({ id }) => ({ id, text: built.text.items[id] as string }))
            },
            secrets: [],
            notes: standIns,
            blocked
        }
    }

    if (unusable) return none(unusable)
    const module = connection && (ports.modules ?? MODULES).get(connection.kind)
    const cannotRun = `This Grant cannot run a \`${kind}\` action, so a run would not be sent. Choose another executor for the action, or check its connection.`

    if (!connection || !module) return none(cannotRun)

    const built = buildDispatchRequest(facts)
    if (!built.ok) return none(`${built.problem}. Correct the action.`)
    let preview: DispatchPreview
    let grantContext: Record<string, unknown> | undefined

    try {
        const executor = module.create(sealedContext(connection, ports)).executors?.[kind]
        if (!executor) return none(cannotRun)
        if (!executor.preview) {
            return none(
                `A \`${kind}\` action cannot be previewed: its connector does not show what it would send. To see it, start a run where that is safe.`
            )
        }
        const request = built.request(MASK)

        grantContext = request.grantContext && { ...request.grantContext }
        preview = await executor.preview(request)
    } catch (error) {
        if (error instanceof ConnectorError) {
            const { hint } = error.options
            return none(hint ? `${error.message} ${hint}` : error.message)
        }
        // The class alone: what a connector threw may quote the settings.
        ports.log?.error({ kind, errorName: classNameOf(error) }, 'a request could not be previewed')
        return none('The request could not be built. Ask a Grant administrator to check the server’s log.')
    }

    const { body } = preview.request
    const cut = body === undefined ? undefined : startOf(body, MAX_ANSWERED_BODY)
    const keeps = module.manifest !== undefined && keepsProjectSecrets(module.manifest)
    const own = keeps
        ? (await ports.store.listProjectSecrets({ orgId: project.orgId }, project.id)).filter(
              (each) => each.connectionId === connection.id
          )
        : []
    const set = new Set([...connection.secrets, ...own].map(({ name }) => name))
    // Those the connector always needs are told of the connection itself.
    const always = module.manifest?.connection?.secrets.filter((secret) => secret.required) ?? []
    const missing = preview.secrets.filter(
        (name) => !set.has(name) && !always.some((secret) => secret.name === name)
    )
    const address = guarded(preview.request.url, ports.privateAccess)

    if (missing.length > 0) blocked.push((keeps ? lacksBoth : lacks)(connection, missing))
    // The connection's own address is told of already, where that is what is refused.
    if (address.refused && !blocked.includes(address.refused)) blocked.push(address.refused)

    return {
        request: { ...preview.request, ...(cut !== undefined && { body: cut, bodyCut: true }) },
        ...(grantContext && { grantContext }),
        secrets: preview.secrets.map((name) => ({ name, set: set.has(name) })),
        notes: [...preview.notes, ...(address.note ? [address.note] : []), ADDED_ON_THE_WAY, ...standIns],
        blocked
    }
}
