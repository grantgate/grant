// SPDX-License-Identifier: Apache-2.0
// The connector contract (.plan/11 §5–§9). Connectors see Grant only through these types: they never
// import core, db or auth, and every HTTP call goes through `ctx.http`.

import type { ExecutorKind, ResultMode } from '@grantgate/config-model'

export type Capability = 'scm' | 'executor' | 'notifier' | 'inbound' | 'release_source'

/** Bumped on breaking changes; the loader refuses connectors built for another version (D-11.2). */
export const SDK_VERSION = 1

export interface ExecutorManifest {
    kind: ExecutorKind
    displayName: string
    description: string
    mapping: MappingSpec
    resultModes: readonly ResultMode[]
    defaultResultMode: ResultMode
    supportsCancel: boolean
    supportsStatus: boolean
    correlation: 'run_details' | 'title_marker' | 'none'
    snippet: boolean
}

export interface MappingSpec {
    target: 'inputs' | 'body' | 'parameters' | 'variables' | 'none'
    /** `string`: every rendered value is stringified (07). */
    valueType: 'string' | 'json'
    /** Including `grant_context` where the executor adds it. */
    maxKeys?: number
    secretsAllowed: 'none' | 'headers_auth'
}

export interface ConnectorManifest {
    id: string
    version: string
    displayName: string
    capabilities: readonly Capability[]
    sdkVersion: typeof SDK_VERSION
    executors?: readonly ExecutorManifest[]
}

// ── Context ───────────────────────────────────────────────────────────────────────────────────────────

export interface ConnectionInfo {
    id: string
    orgId: string
    kind: string
    name: string
    config: unknown
}

export interface SafeRequestInit extends RequestInit {
    /** The whole request, redirects and body included. Default 15 000, at most 30 000 (13 §7.1). */
    timeoutMs?: number
    /** Default 1 MiB. */
    maxResponseBytes?: number
    /** Label for metrics and logs, such as `dispatch`. */
    operation?: string
    /** At most 3 (the default); each hop is checked again. */
    followRedirects?: number
    /** Headers that carry credentials besides Authorization and Cookie, dropped when a redirect leaves the origin. */
    credentialHeaders?: readonly string[]
}

/**
 * fetch with Grant's egress policy (13). It never throws a bare TypeError: a request that could not be
 * sent throws `ConnectorError('unavailable', { sentToProvider: 'no' })`, and a timeout after the request
 * left throws `ConnectorError('timeout', { sentToProvider: 'unknown' })`.
 */
export type SafeFetch = (input: string | URL, init?: SafeRequestInit) => Promise<Response>

export interface SecretReader {
    /** Throws `ConnectorError('auth_failed')` when the secret is missing. */
    get(name: string): Promise<string>
    getOptional(name: string): Promise<string | undefined>
}

/** Per-process cache (TokenCache port in 09). Nothing in it has to survive a restart. */
export interface Kv {
    get<T>(key: string): Promise<T | undefined>
    set<T>(key: string, value: T, ttlSeconds: number): Promise<void>
    delete(key: string): Promise<void>
}

export interface Logger {
    debug(message: string, fields?: Record<string, unknown>): void
    info(message: string, fields?: Record<string, unknown>): void
    warn(message: string, fields?: Record<string, unknown>): void
    error(message: string, fields?: Record<string, unknown>): void
}

export interface Clock {
    now(): Date
}

export interface ConnectorCrypto {
    /** PEM (PKCS#1 or PKCS#8), escaped newlines, service-account JSON or base64 of those → PKCS#8 PEM. */
    normalizePrivateKey(raw: string, name: string): string
    signJwtRs256(
        claims: Record<string, unknown>,
        pkcs8Pem: string,
        header?: Record<string, unknown>
    ): Promise<string>
    hmacSha256(key: Uint8Array | string, data: Uint8Array | string): Promise<Uint8Array>
    timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean
}

export interface ConnectorContext {
    connection: ConnectionInfo
    http: SafeFetch
    secrets: SecretReader
    kv: Kv
    log: Logger
    clock: Clock
    crypto: ConnectorCrypto
    signal: AbortSignal
    /** GRANT_BASE_URL. */
    baseUrl: string
    /** `${baseUrl}/hooks/${connection.id}`. */
    hookUrl: string
}

// ── Executor ──────────────────────────────────────────────────────────────────────────────────────────

export interface GrantContext {
    v: 1
    runId: string
    runUrl: string
    /** `${baseUrl}/api/v1/runs/${runId}`: the workflow appends `/finish` or `/events`. */
    callbackUrl: string
    /** `grant_run_…`. Never logged. */
    token: string
}

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

export type RenderedMapping =
    | { kind: 'inputs'; values: Record<string, string> }
    | { kind: 'json'; value: JsonValue }
    | { kind: 'none' }

export interface DispatchRequest {
    run: {
        id: string
        number: number
        url: string
        actor: { id: string; label: string }
        environmentId?: string
        source: 'web' | 'chat' | 'api' | 'agent'
    }
    release: { tag: string; version?: string; commitSha?: string }
    action: { id: string; label: string }
    /** The executor config after template rendering (07). */
    config: unknown
    mapping: RenderedMapping
    /** Present when the action keeps `includeGrantContext` on (D-11.4). */
    grantContext?: GrantContext
    /** How Grant learns the result; an executor that must correlate needs to know whether it may. */
    resultMode?: ResultMode
    /** The run id. */
    idempotencyKey: string
}

export interface ExternalRef {
    id: string
    url?: string
    data?: Record<string, string | number>
}

export interface DispatchResult {
    externalRef?: ExternalRef
    /** Stored in run.executor_state. */
    state?: Record<string, unknown>
    /** Synchronous executors only. */
    completed?: 'succeeded'
    /** The provider accepted the dispatch but did not say which run it started: correlate it. */
    needsCorrelation?: boolean
    note?: string
}

export interface StatusReport {
    status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled'
    /** Raw, such as `completed/success`. */
    providerStatus: string
    url?: string
    note?: string
    links?: Array<{ label: string; url: string }>
    finishedAt?: Date
}

export interface SnippetInput {
    action: { id: string; label: string }
    project: { slug: string }
    config: unknown
    mappingKeys: readonly string[]
    resultMode: ResultMode
}

export interface Snippet {
    language: 'yaml' | 'bash' | 'json' | 'groovy'
    title: string
    content: string
    notes: string[]
}

export interface ExecutorValidationInput {
    config: unknown
    mappingKeys: readonly string[]
    /** Rendered sample values, when the builder has them, to check sizes. */
    sampleValues?: Record<string, string>
    resultMode: ResultMode
}

/** Codes are namespaced `executor.<kind>.*` (D-11.12); config-model merges them into its issues. */
export interface ValidationIssue {
    code: string
    severity: 'error' | 'warning'
    message: string
    /** Relative to the action's executor, such as `config.ref` or `mapping`. */
    path?: string
}

export interface Executor {
    dispatch(request: DispatchRequest): Promise<DispatchResult>
    status?(ref: ExternalRef, state: Record<string, unknown> | undefined): Promise<StatusReport>
    cancel?(ref: ExternalRef): Promise<void>
    /** Finds a run started by an uncertain dispatch (09 §8.4). */
    correlate?(request: DispatchRequest, since: Date): Promise<ExternalRef | undefined>
    /** Pure. */
    snippet?(input: SnippetInput): Snippet
    /** Pure. */
    validate?(input: ExecutorValidationInput): ValidationIssue[]
}

// ── Inbound ───────────────────────────────────────────────────────────────────────────────────────────

export interface InboundRequest {
    method: string
    url: URL
    headers: Headers
    rawBody: Uint8Array
    receivedAt: Date
}

export type VerifyResult =
    | { ok: true; deliveryId: string }
    | {
          ok: false
          reason:
              | 'missing_signature'
              | 'bad_signature'
              | 'stale'
              | 'wrong_audience'
              | 'wrong_signer'
              | 'unknown_key'
              /** The connection has no secret to check with: the fix is on Grant's side, not the sender's. */
              | 'missing_secret'
      }

export type NormalizedEvent =
    | { type: 'run.status'; deliveryId: string; externalRef: ExternalRef; report: StatusReport }
    | { type: 'ping'; deliveryId: string }

export interface InboundHandler {
    /** Must not parse the body: it runs before anything trusts it. */
    verify(request: InboundRequest): Promise<VerifyResult>
    parse(request: InboundRequest, verified: Extract<VerifyResult, { ok: true }>): Promise<NormalizedEvent[]>
}

// ── Module ────────────────────────────────────────────────────────────────────────────────────────────

export interface ConnectorInstance {
    /** Keyed by executor kind. */
    executors?: Partial<Record<ExecutorKind, Executor>>
    inbound?: InboundHandler
}

export interface ConnectorModule {
    manifest: ConnectorManifest
    /** Binds capabilities to one connection. Cheap and synchronous. */
    create(ctx: ConnectorContext): ConnectorInstance
}
