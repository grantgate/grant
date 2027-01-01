// SPDX-License-Identifier: Apache-2.0
// The connector contract (.plan/11 §5–§9). Connectors see Grant only through these types: they never
// import core, db or auth, and every HTTP call goes through `ctx.http`.

import type { ButtonPayload, CardDocument, CardIssue, Locale } from '@grantgate/card-model'
import type { ChannelMode, ExecutorKind, NotifierKind, ResultMode, SourceKind } from '@grantgate/config-model'
import type { Joined, Words } from '@grantgate/words'

export type Capability = 'scm' | 'executor' | 'notifier' | 'inbound' | 'release_source'

/** Bumped on breaking changes; the loader refuses connectors built for another version (D-11.2). */
export const SDK_VERSION = 1

/** What stands where a secret or a credential goes in anything that is only shown. */
export const MASK = '••••'
/** How long a run's token (`grant_run_…`) is, for a preview to measure a request as it will be sent. */
export const RUN_TOKEN_LENGTH = 59

/**
 * One setting of an action's `executor.config`, as a form draws it. It describes and never judges: what a
 * config must hold is for the connector's validator to say (`ConnectorModule.validators`).
 *
 * A client edits as JSON what it cannot draw: the whole config of a kind that declares no settings, a key
 * that is not declared, a value of another shape than declared, and a setting of a type it does not know.
 * What it cannot draw it keeps as it is.
 */
export interface ExecutorField {
    /** Its key in `executor.config`, or in the group or the list entry that holds it. */
    key: string
    label: string
    /** What it is for and what may be written, shown under the field. */
    help: string
    /** `number` is a whole number; `choice` is one of `options`; `map` is names to texts, such as headers. */
    type: 'text' | 'number' | 'boolean' | 'choice' | 'map'
    /**
     * A config without it is refused, unless `fromSource` gives it one. Of a field in a group or a list, that
     * is when the group or the entry is there; of one with `when`, when that holds.
     */
    required?: boolean
    /**
     * Left out, the project's `sources` give it: the `field` of the first source of this `kind` and, with
     * `matching`, of the first whose own field of that name is, ignoring case, the setting of that name beside
     * this one, written or given. Where none has it, it stays left out.
     */
    fromSource?: { kind: SourceKind; field: 'repo' | 'defaultBranch'; matching?: 'repo' }
    /** What leaving it out means. */
    default?: JsonValue
    /** A value to show in the empty field. */
    example?: JsonValue
    options?: readonly string[]
    /** Text of several lines. */
    multiline?: boolean
    /** Takes `{{ … }}` templates; a `map` takes them in its texts. */
    template?: boolean
    /** A template here may read a secret, as `{{ secrets.NAME }}` (`allowed`), or has to (`required`). */
    secrets?: 'allowed' | 'required'
    /**
     * The list of the connector's `lookups` that offers values for it. `params` says, for each of the
     * lookup's params, which setting beside this one it is: as written, or as its `fromSource` gives it.
     * Read of a setting of its own, not of a field in a group or a list: the dashboard suggests nothing there.
     */
    lookup?: { resource: string; params?: Readonly<Record<string, string>> }
    /** Of use only while the choice `key` beside it is one of `is`. */
    when?: { key: string; is: readonly string[] }
}

/**
 * A setting of its own, or one made of fields: a `group` is an object of them and a `list` is a list of such
 * objects. Neither holds another group or list: what is nested deeper is edited as JSON.
 */
export type ExecutorSetting =
    | ExecutorField
    | (Pick<ExecutorField, 'key' | 'label' | 'help' | 'required' | 'default'> & {
          type: 'group' | 'list'
          fields: readonly ExecutorField[]
      })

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
    /** The settings of `executor.config`, in the order a form asks them. Absent: they are edited as JSON. */
    settings?: readonly ExecutorSetting[]
}

export interface MappingSpec {
    target: 'inputs' | 'body' | 'parameters' | 'variables' | 'none'
    /** `string`: every rendered value is stringified (07). */
    valueType: 'string' | 'json'
    /** Including the keys in `adds`. */
    maxKeys?: number
    /**
     * The keys Grant adds to the mapping by itself, so that a form can show them and count them against
     * `maxKeys`. `setting` names the boolean setting of the executor that leaves the key out when `false`.
     */
    adds?: ReadonlyArray<{ key: string; setting: string }>
    secretsAllowed: 'none' | 'headers_auth'
    /**
     * The list of the connector's `lookups` that offers the keys the target takes, for a form to suggest them
     * and to check a mapping against them. `params` says, as for a setting's `lookup`, which setting of the
     * executor each of its params, needed or optional, is.
     */
    lookup?: { resource: string; params?: Readonly<Record<string, string>> }
}

/**
 * One setting of a connection, kept in `connection.config` (never a secret). The dashboard draws its form
 * from these, and the server refuses a config that does not fit them (11 §3).
 */
export interface ConnectionField {
    /** The key in `connection.config`, such as `clientId`. */
    key: string
    label: string
    /** Where to find the value and what it is for, shown under the field. */
    help: string
    /** Names the sentence of `help`, where Grant has one for it. */
    helpWords?: Words
    /** `url` takes https:// only; `list` is several lines of text; `choice` is one of `options`. */
    type: 'text' | 'url' | 'number' | 'list' | 'choice'
    required?: boolean
    options?: readonly string[]
    /** An example value, shown in the empty field. */
    example?: string
    /**
     * Secrets whose credentials are sent to this address (a GitHub App JWT to its API URL). Changing the
     * address needs them typed again, so a person who may write a secret but never read it cannot send
     * what is made from it somewhere else. `*` stands for every secret the connection holds, for a connector
     * whose secrets have names of the organization's choosing (`otherSecrets`).
     */
    sendsSecrets?: readonly string[]
}

/** A manifest's help with what names it, from `said()`. */
export const helpSaid = ({ message, words }: { message: string; words: Words }) => ({
    help: message,
    helpWords: words
})

/** One secret a connection keeps, sealed: written once, never shown again (13 §8). */
export interface ConnectionSecret {
    /** Its name, such as `PRIVATE_KEY`. */
    name: string
    label: string
    help: string
    helpWords?: Words
    required?: boolean
    /** Several lines, such as a PEM key: the dashboard offers a text area. */
    multiline?: boolean
}

/** How an organization sets up a connection of this kind (11 §3). */
export interface ConnectionManifest {
    fields: readonly ConnectionField[]
    secrets: readonly ConnectionSecret[]
    /**
     * Other secrets a connection may keep under names of the organization's choosing, such as a channel's
     * webhook URL: said here, or none are taken.
     */
    otherSecrets?: { help: string; helpWords?: Words }
    /** What else to know of the URL the service sends events to, said under it on a connection's page. */
    endpoint?: { help: string; helpWords?: Words }
    /** `form`: the fields and secrets are typed in. A redirect flow (GitHub's App manifest) comes later. */
    setup: { kind: 'form' }
}

export interface ConnectorManifest {
    id: string
    version: string
    displayName: string
    capabilities: readonly Capability[]
    sdkVersion: typeof SDK_VERSION
    /** What a connection of this kind holds. A connector without one cannot be set up from the dashboard. */
    connection?: ConnectionManifest
    executors?: readonly ExecutorManifest[]
    notifier?: NotifierManifest
    /** The lists `ConnectorInstance.lookup` reads. */
    lookups?: readonly LookupManifest[]
}

/** A list offered to choose from instead of a text field, such as a connection's repositories (11 D-11.11). */
export interface LookupManifest {
    resource: string
    /** What the list is of, such as `repo`: each is needed to read it. */
    params?: readonly string[]
    /** What may say more of it, such as `ref`: passed on where the caller gives it. */
    optional?: readonly string[]
}

/**
 * How long the caller of `ConnectorInstance.lookup` waits for it, through `ConnectorContext.signal`. A
 * connector that reads much answers what it has before then, as `incomplete`.
 */
export const LOOKUP_TIMEOUT_MS = 20_000

export interface LookupItem {
    /** What is stored when this is chosen. */
    value: string
    label: string
    description?: string
    /** Of a list of what a target takes, such as a workflow's inputs: what it asks of this one. */
    input?: LookupInput
}

export interface LookupInput {
    type: 'text' | 'number' | 'boolean' | 'choice'
    required: boolean
    /** What the target takes where nothing is sent. */
    default?: string
    /** The target refuses a request that does not send it: it is required, and nothing stands in for it. */
    mustSend?: true
    /** Whether the target refuses that cannot be told: what is said of the input was not all understood. */
    mustSendUnknown?: true
    /** The values a `choice` takes. */
    options?: string[]
}

export interface LookupResult {
    items: LookupItem[]
    /** Some may be missing: a limit was reached, or a part could not be read. */
    incomplete: boolean
    /**
     * Why what the list is of cannot be used at all, and what to do, in the connector's words: a workflow
     * that cannot be started, say. The list is then empty.
     */
    unusable?: string
    /** Names the sentence of `unusable`, where Grant has one for it. */
    unusableWords?: Words
    /** With `unusable`: it cannot be started as it is written, which is more than that it cannot be read. */
    notStartable?: true
    /** With `incomplete`: every item is listed, and only what is said of some could not be told. */
    itemsWhole?: true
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
    /** The same, with the `client_email` of a service-account JSON key (also when base64-wrapped). */
    readPrivateKey(raw: string, name: string): { pem: string; clientEmail?: string }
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
    /** The one of them that is given the release's tag as it is; absent where none is. */
    tagKey?: string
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
    /** Absent when the document's mode is not one the kind supports: that is already reported. */
    resultMode?: ResultMode
}

/** Codes are namespaced `executor.<kind>.*` (D-11.12); config-model merges them into its issues. */
export interface ValidationIssue {
    code: string
    severity: 'error' | 'warning'
    message: string
    /** Which sentence the message is, or which sentences, where Grant has ids for them. */
    words?: Words | Joined
    /** Relative to the action's executor, such as `config.ref` or `mapping`. */
    path?: string
}

/**
 * Checks the settings of one action when a configuration is validated, published, exported or imported
 * (CFG-502). It is pure, needs no connection, and answers whatever a person or an import wrote without
 * throwing.
 *
 * `config` is what the document writes, templates unrendered, with what a source gives for what the action
 * leaves out already filled in. A `${NAME}` that an import has yet to bind is not a value: it is the
 * caller's to leave out what is found at one.
 */
export type ExecutorValidator = (input: ExecutorValidationInput) => ValidationIssue[]

/** The request a dispatch would send, to be shown to a person (US-024). */
export interface DispatchPreview {
    request: {
        method: string
        url: string
        /** Names in lower case. */
        headers: Record<string, string>
        /** The text as it would be sent. */
        body?: string
    }
    /** The secrets the request refers to, by name. */
    secrets: string[]
    /** What only sending can tell, in words. */
    notes: string[]
}

export interface Executor {
    dispatch(request: DispatchRequest): Promise<DispatchResult>
    /**
     * What `dispatch` would send for this request, byte for byte but where `MASK` stands for a secret or a
     * credential, and without the headers the way out adds, such as `user-agent` and `content-length`. It
     * reads no secret, gets no token, sends nothing and keeps nothing: what only the provider knows is said
     * in `notes`. Fails with the error `dispatch` would give before it sends anything.
     */
    preview?(request: DispatchRequest): Promise<DispatchPreview>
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
    /**
     * The raw bytes, taken from the sender when first asked for and the same ones after that. A handler
     * that can check the request by its headers does so before it asks; one that signs the body asks, and
     * checks the bytes before it parses them. Rejects when the body cannot be read, such as one over the
     * size limit: a handler lets that through.
     */
    body(): Promise<Uint8Array>
    receivedAt: Date
}

export type VerifyResult =
    | {
          ok: true
          deliveryId: string
          /**
           * A hash of the bearer credential, for platforms that authenticate with a token instead of signing
           * the body: core may refuse a second use of it once the platform is known to mint one per request.
           */
          credentialId?: string
      }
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
              /**
               * The check could not run, such as the provider's signing keys being unreachable: answer 503 so
               * the sender may retry, not 401. Nothing about the request is trusted.
               */
              | 'unavailable'
      }

export type NormalizedEvent =
    | { type: 'run.status'; deliveryId: string; externalRef: ExternalRef; report: StatusReport }
    | { type: 'ping'; deliveryId: string }
    | { type: 'interaction.button'; deliveryId: string; button: ButtonPayload; context: InteractionContext }
    | {
          type: 'interaction.message'
          deliveryId: string
          /**
           * `added`: the app joined a space; `mention`, `direct` (a direct message, which needs no mention)
           * and `command` (a slash command): someone asked it something (20.8).
           */
          trigger: 'added' | 'mention' | 'direct' | 'command'
          /** The conversation is the person's own with the app: a command or an `added` can be in one too. */
          direct?: true
          text: string
          context: InteractionContext
      }

/** Who pressed or wrote, as the chat platform reports it (11 §9, D-19). */
export interface ChatActor {
    /** The notifier kinds people press buttons in. */
    provider: Extract<NotifierKind, 'google_chat' | 'slack' | 'teams' | 'discord'>
    /** `users/123`, `U012AB`, … */
    externalId: string
    /** Only when the platform verified it: the one thing identity linking may trust (D-19). */
    email?: string
    emailVerified: boolean
    /**
     * Whether a token the platform signed for this user proves who pressed, beyond the request itself.
     * Without it the actor's ids come from a body nothing ties to the request's token, so core runs no
     * action straight from the press: it sends a signed link to confirm in Grant (D-11.27).
     */
    identityProven: boolean
    /**
     * The platform is the authority for the address, as Google is for a gmail.com one and for one of a
     * Workspace domain. Without it the address was verified once, and may be someone else's by now.
     */
    emailAuthoritative?: true
    /** The proof of who this is could not be checked just now, as where the platform's keys did not load. */
    identityUnavailable?: true
    /**
     * Where a setting of the connection or of the app may be why `identityProven` is false: what an
     * administrator checks, in Grant's own words, for the person who asked.
     */
    identityHint?: string
    /** Which hint `identityHint` is, for an answer in another language. */
    identityHintKind?: 'noEmail' | 'audienceNotAllowed'
    /** Never used for authorization. */
    displayName?: string
}

/** Where a platform keeps a message, stored as `card_message.platform_ref`: `{ name: 'spaces/A/messages/B' }`. */
export type MessageRef = Readonly<Record<string, string>>

export interface InteractionContext {
    actor: ChatActor
    /** The space or channel the interaction came from. */
    channel?: string
    /** The message that carried the pressed button. */
    messageRef?: MessageRef
    /**
     * Whether the platform signed this request's body (Slack's HMAC, Discord's Ed25519), so what was
     * pressed is what the actor pressed. A bearer token alone (Google Chat) proves the sender, not the
     * body: core then needs a single-use credential or a confirm step in Grant (D-11.27).
     */
    requestSigned: boolean
}

export interface InboundHandler {
    /** Must not parse the body: it runs before anything trusts it. Asks for it only when the check needs it. */
    verify(request: InboundRequest): Promise<VerifyResult>
    parse(request: InboundRequest, verified: Extract<VerifyResult, { ok: true }>): Promise<NormalizedEvent[]>
}

// ── Notifier ──────────────────────────────────────────────────────────────────────────────────────────

export interface NotifierManifest {
    platform: NotifierKind
    modes: readonly ChannelMode[]
    supportsUpdate: boolean
    supportsThread: boolean
    supportsDm: boolean
    supportsEphemeral: boolean
    /** `intent`: `g1:{intentId}` backed by `button_intent` (D-11.7). */
    buttonEncoding: 'payload' | 'intent'
    /**
     * Its webhook channels read a secret, under the name each channel gives, as the address they post to: a
     * project may then keep that address as a value of its own. What the notifier reads under that name may
     * so be one project's: it is not to be kept in `ctx.kv`, which every project shares.
     */
    webhookSecret?: {
        /** Whether a text is such an address on this platform: the rule the notifier posts by. */
        isAddress(text: string): boolean
        /** What to copy from where, said where a text is not such an address. It holds no text that was sent. */
        hint: string
        words?: Words
    }
}

/**
 * A channel's address on the platform. `app`: the space or channel name; `webhook`: the name of the
 * connection secret that holds the incoming-webhook URL, which is itself a credential (20.9).
 */
export interface ChannelTarget {
    mode: ChannelMode
    address: string
}

/** What in Grant uses a connection, for its test to check against the provider. */
export interface ConnectionUses {
    /** The channels of published project configurations that send through it, `usedBy` as project/channel. */
    channels: ReadonlyArray<ChannelTarget & { usedBy: string }>
    /** There are channels beyond these, which were not read. */
    more?: boolean
    /** With `more`: how many were read. `channels` are fewer where the caller judged some of them itself. */
    read?: number
}

export interface NotifierRenderOptions {
    mode: ChannelMode
    /** Webhook mode: the signed link that opens Grant's confirm page for a button (08 §10.2). */
    signedLink?: (payload: ButtonPayload) => string
}

export interface RenderedMessage {
    /** The platform's JSON, ready to send. */
    body: unknown
    warnings: CardIssue[]
    /** Canonical payloads in render order: core stores one `button_intent` row each for `intent` encoding. */
    buttons: ButtonPayload[]
}

export type InteractionReply =
    | { kind: 'replace_card'; card: CardDocument }
    /** Only the actor sees it. `locale` is that of `text`, for what the platform's connector adds to it. */
    | { kind: 'ephemeral'; text: string; link?: ReplyLink; locale?: Locale }
    | { kind: 'message'; text: string; link?: ReplyLink; locale?: Locale }
    | { kind: 'ack' }

/** A link after a reply's text, such as the signed confirm link: sent as it is, never escaped as text. */
export interface ReplyLink {
    label: string
    /** https only. */
    url: string
}

export interface PlatformResponse {
    status: number
    headers: Record<string, string>
    body: unknown
}

export interface HealthCheck {
    id: string
    status: 'ok' | 'warn' | 'fail'
    /** What is wrong and how to fix it, for the connection page. */
    message: string
    /** Names the sentences of `message`, where Grant has them: its own, and what it says to do. */
    words?: Words | Joined
}

export interface Notifier {
    /** Pure: the card as the platform's message, plus limit warnings. */
    render(card: CardDocument, options: NotifierRenderOptions): RenderedMessage
    post(
        target: ChannelTarget,
        message: RenderedMessage,
        options?: { threadKey?: string }
    ): Promise<MessageRef>
    update?(ref: MessageRef, message: RenderedMessage): Promise<void>
    /** Undefined when the platform has no direct conversation with that user yet. */
    sendDm?(user: { externalId: string }, message: RenderedMessage): Promise<MessageRef | undefined>
    /** Pure: the synchronous HTTP answer to an interaction. */
    reply(reply: InteractionReply, context: InteractionContext): PlatformResponse
    health?(targets: readonly ChannelTarget[]): Promise<HealthCheck[]>
}

// ── Module ────────────────────────────────────────────────────────────────────────────────────────────

export interface ConnectorInstance {
    /** Keyed by executor kind. */
    executors?: Partial<Record<ExecutorKind, Executor>>
    inbound?: InboundHandler
    notifier?: Notifier
    /**
     * Reads one of the lists the manifest names, with its `params`. Every text in it is the provider's, so
     * the connector caps it and drops control characters. Refusals are `ConnectorError`s.
     */
    lookup?(resource: string, params: Readonly<Record<string, string>>): Promise<LookupResult>
}

export interface ConnectorModule {
    manifest: ConnectorManifest
    /** Binds capabilities to one connection. Cheap and synchronous. */
    create(ctx: ConnectorContext): ConnectorInstance
    /** By executor kind, the same check as `Executor.validate`, for where no connection is at hand. */
    validators?: Partial<Record<ExecutorKind, ExecutorValidator>>
    /** By executor kind, the same as `Executor.snippet`, for where no connection is at hand. Pure. */
    snippets?: Partial<Record<ExecutorKind, (input: SnippetInput) => Snippet>>
    /**
     * Checks a connection against its provider, for the connection page's Test and the health job
     * (11 §5.2): its settings, that its credentials sign in, and what it can reach. Each check says what is
     * wrong and how to fix it; a `fail` makes the connection `error`, a `warn` `degraded`.
     */
    test?(ctx: ConnectorContext, uses?: ConnectionUses): Promise<HealthCheck[]>
}
