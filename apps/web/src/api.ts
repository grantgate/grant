// SPDX-License-Identifier: Apache-2.0
// Calls to Grant's API and Better Auth's routes from the dashboard. Errors are RFC 9457 problems (09 §14);
// ApiError carries what the person needs to read: what is wrong and what to do.

import type {
    ChangeSummary,
    ColorToken,
    ConfigIssue,
    ExecutorKind,
    Permission,
    ProjectRole,
    ReleaseEventType,
    ReleaseStatus,
    ResultMode,
    RunEventType,
    RunStatus,
    RunUnstarted
} from '@grantgate/config-model'
import { API_BASE_PATH } from '@grantgate/sdk'
import type { Joined, Words } from '@grantgate/words'
import type { ErrorTerms } from './error-words.ts'

export class ApiError extends Error {
    readonly status: number
    readonly code: string
    readonly hint?: string
    /** The whole problem document, for what a page shows beyond the message (`errors`, `warnings`). */
    readonly body: Record<string, unknown>
    /** The seconds the server asks a caller to wait before sending again. */
    retryAfter?: number
    /** The dashboard's own words, for an error it wrote rather than the server. */
    terms?: ErrorTerms

    constructor(
        status: number,
        code: string,
        message: string,
        hint?: string,
        body: Record<string, unknown> = {}
    ) {
        super(message)
        this.status = status
        this.code = code
        this.hint = hint
        this.body = body
    }
}

/** A finding of the configuration checks (03 §15) and what a change touches, as the server sends them. */
export type { ChangeSummary, ConfigIssue }

export interface PublishedConfig {
    revisionId: string
    number: number
    publishedBy: string | null
    publishedAt: string | null
    document: Record<string, unknown>
}

export interface RevisionSummary {
    revisionId: string
    number: number
    status: 'published' | 'superseded'
    publishedAt: string | null
}

export interface RevisionDocument extends RevisionSummary {
    document: unknown
}

export interface Draft {
    id: string
    status: 'draft' | 'pending_approval'
    draftVersion: number
    baseRevisionId: string | null
    editors: string[]
    changeSummary: ChangeSummary | null
    rejection: { reason: string; by: string; at: string } | null
    document: unknown
}

export interface ConfigCheck {
    valid: boolean
    errors: ConfigIssue[]
    warnings: ConfigIssue[]
    summary?: ChangeSummary
    requiresApproval?: boolean
    /** With a CFG-719 warning: what publishing or approving takes to confirm it. */
    confirmProductionValues?: string
}

/** What is wrong with the condition or the reason of a rule, as the rule tester says it. */
export interface RuleProblem extends ConfigIssue {
    /** Offsets in that text, where the server could tell. */
    range?: { start: number; end: number }
}

/** What one rule said of one release, with the environments it said it in (null: actions with none). */
export interface Judged {
    result: 'matched' | 'not_matched' | 'not_judged'
    environments: (string | null)[]
    code: string | null
    /** `reason`: it matched, and its reason could not be written. */
    failed: 'when' | 'reason' | null
    /** Why there was no room to judge it, where the condition by itself is not why. */
    limit?: 'together' | 'release' | undefined
}

/** What the server says of one release in one place. */
export interface TestedPlace {
    environment: string | null
    /** The actions the release has a button for here. */
    offered: string[]
    /** The rule whose recommendation the release shows here. */
    recommendedBy: string | null
    /** Matched rules whose recommendation came to nothing here. */
    passed: {
        ruleId: string
        reason: 'outranked' | 'held' | 'not_offered' | 'not_judged' | 'too_much'
        by: string | null
    }[]
}

/** A release typed by hand, for the rules to be tried on. */
export interface TriedTag {
    tag: string
    /** The kind of release, where the tag alone does not say. */
    type?: string
}

export interface TestedRelease {
    /** Null: the one typed by hand. */
    id: string | null
    tag: string
    type: string
    /** Every rule, in the order of the document. Null: the releases before this one took all a test may. */
    rules: { ruleId: string; judged: Judged[] }[] | null
    /** What the release would recommend, in each environment that would recommend something. */
    recommended: { environment: string | null; actionId: string }[]
    /** Left out where the release was not judged. */
    places?: TestedPlace[] | undefined
    /** Environments whose calendar cannot be read: nothing is judged there. */
    unreadable: string[]
}

/** The events that read the routes of a project. */
export type TriedEvent =
    | 'release.ready'
    | 'release.failed'
    | 'run.awaiting_approval'
    | 'run.started'
    | 'run.finished'

/** Where an event would go (04 §13.2). `sure` is false where that depends on what was not picked. */
export interface RouteTest {
    routes: {
        id: string
        result: 'matched' | 'not_matched' | 'depends' | 'failed' | 'not_reached' | 'not_tried'
        message?: string
        words?: Words
    }[]
    channels: { id: string; sure: boolean; routes: string[]; default: boolean; actions: string[] }[]
}

export interface RuleTest {
    /** Every rule of the document that was tried, in its order. */
    rules: { ruleId: string; problems: RuleProblem[] }[]
    /** The latest releases, newest first; none where only the problems were asked for. */
    releases: TestedRelease[]
    warnings: string[]
    /** What names each of `warnings`, in their order. */
    warningWords?: Array<Words | null>
}

/** What one release type makes of a tag: the version it reads, or why it does not take it. */
export interface TagRead {
    version: TagVersion | null
    refusal: { code: string; message: string; words?: Joined } | null
}

export interface TagVersion {
    raw: string
    major?: number
    minor?: number
    patch?: number
    prerelease: string[]
    build: string[]
}

/** What announcing a tag would do, and what each release type makes of it by itself. */
export interface TestedTag extends TagRead {
    tag: string
    type: string | null
    types: Array<TagRead & { type: string; captures?: Record<string, string> }>
}

export interface TagTest {
    warning?: string
    warningWords?: Joined
    results: TestedTag[]
}

/** A `${NAME}` of an export (03 §21, 14 §2.3), with where its document uses it. */
export type ImportPlaceholder = {
    name: string
    description: string
    uses: string[]
} & (
    | { type: 'connection'; capability?: string; connectorKind?: string }
    | {
          type: 'value'
          example?: string
          /** A hint for the person only: the server never runs it. */
          pattern?: string
          default?: string
          options?: string[]
          format?: 'email'
          multiple: boolean
          optional: boolean
      }
)

/** What an imported configuration would run, and who may run it (04 §17.2 step 5). */
export interface ImportRisks {
    executors: Array<{
        action: string
        label: string
        kind: string
        target: string | null
        /** A workflow action's repository as written: the one part of `target` a placeholder can fill. */
        repo: string | null
        environments: string[]
        danger: boolean
    }>
    hosts: string[]
    runners: Array<{ action: string; roles: string[]; users: string[]; groups: string[] }>
    /** Who may approve a button, or anything in an environment, besides those who may run or publish. */
    approvers: Array<{
        scope: 'action' | 'environment'
        id: string
        roles: string[]
        users: string[]
        groups: string[]
    }>
    unconfirmed: Array<{ action: string; environment: string }>
    hidingRules: Array<{ rule: string; hides: string[] }>
    /** Channels posting to a URL kept in a secret: where they post is the secret's to say. */
    webhooks: Array<{ channel: string; secret: string }>
    /** Inputs loading their options from a path on a connection's host. */
    remoteOptions: Array<{ action: string; input: string; connection: string | null; path: string }>
}

/** What checking an export found (09 D-09.28). */
export interface ImportCheck {
    kind: 'grant.project' | 'grant.template' | null
    metadata: { id: string; name: string; version: string; description: string } | null
    docs: { summary?: string; readme?: string } | null
    project: { slug: string; name: string } | null
    placeholders: ImportPlaceholder[]
    secrets: Array<{ name: string; description: string }>
    risks: ImportRisks | null
    errors: ConfigIssue[]
    warnings: ConfigIssue[]
}

/** What a built-in template says of itself in the list (`GET /api/v1/templates`). */
export interface TemplateSummary {
    id: string
    name: string
    version: string
    description: string
    tags: string[]
    icon: string | null
    summary: string | null
    requires: { connectors: string[]; executorKinds: string[] }
}

/** One built-in template as the export envelope it is (`GET /api/v1/templates/{id}`). */
export interface TemplateExport {
    kind?: string
    exportVersion?: number
    grantVersion?: string
    metadata?: {
        id?: string
        name?: string
        version?: string
        description?: string
        requires?: { connectors?: string[]; executorKinds?: string[] }
        [key: string]: unknown
    }
    docs?: { summary?: string; readme?: string; [key: string]: unknown }
    [key: string]: unknown
}

/** How a connection named by a step is: a connection or connector status, or missing. */
export interface SetupHeld {
    id: string
    connection: string | null
    status: string
}

/** What publishing would refuse in a step: item id (or null for the list) and its codes. */
export interface SetupRefused {
    id: string | null
    codes: string[]
}

export type SetupChecklistState = 'done' | 'not_done' | 'not_known'

export type WorkflowProblemReason =
    | 'not_configured'
    | 'not_found'
    | 'not_startable'
    | 'missing_inputs'
    | 'unsent_inputs'
    | 'not_checked'
    | 'templated'
    | 'no_connection'
    | 'not_allowed'
    | 'unreadable'
    | 'rate_limited'
    | 'not_answered'

export interface WorkflowProblem {
    action: string
    reason: WorkflowProblemReason
    missing?: string[]
    unsent?: string[]
}

type SetupItemBase = {
    state: SetupChecklistState
    skippable: boolean
    /** Left out where the configuration cannot be read. */
    facts?: unknown
}

/** One step of a project's setup, as the server computed it from what is stored. */
export type SetupItem = SetupItemBase &
    (
        | {
              key: 'source' | 'first_action' | 'channels'
              facts?: { count: number; unhealthy: SetupHeld[]; refused: SetupRefused[] | null }
          }
        | {
              key: 'environments'
              facts?: { count: number; names: string[]; refused: SetupRefused[] | null }
          }
        | {
              key: 'release_types'
              facts?: {
                  count: number
                  names: string[]
                  withoutSource: string[]
                  refused: SetupRefused[] | null
              }
          }
        | { key: 'workflow'; facts?: { count: number; problems: WorkflowProblem[] } }
        | {
              key: 'access'
              facts?: {
                  count: number
                  nobodyRuns: string[]
                  tooFewApprovers: Array<{
                      action: string
                      environment: string | null
                      required: number
                      eligible: number
                  }>
              }
          }
        | { key: 'publish'; facts?: { revision: number | null; errors: number | null } }
        | { key: 'first_release'; facts?: { tag: string | null } }
    )

/** `GET /api/v1/projects/{project}/setup-checklist`: what the project still needs, computed now. */
export interface SetupChecklistAnswer {
    configuration: {
        from: 'draft' | 'published' | null
        unreadable: Array<'draft' | 'published'>
        checked: boolean
    }
    items: SetupItem[]
}

/** A release as the server shows it (09 §13.4). */
export interface ReleaseView {
    id: string
    projectId: string
    /** The release type's id. */
    type: string
    tag: string
    version: string
    commitSha: string | null
    ref: string | null
    url: string | null
    status: ReleaseStatus
    revision: number
    fields: Record<string, unknown>
    /** The most commits first. */
    authors: Array<{ name: string; login: string | null; commits: number }>
    readyAt: string | null
    createdAt: string
    updatedAt: string
    source: string
    /** `token:<id>`, `user:<id>` or `connection:<id>`. */
    announcedBy: string
    supersededBy: string | null
    /** The run that built it; an https link. */
    buildUrl: string | null
    /** How many changes it has, which may be more than are kept. */
    changesCount: number
}

/** What `release.deployments` holds, by environment id: all null where this build has not been. */
export type ReleaseDeployments = Record<
    string,
    { status: RunStatus | null; runNumber: number | null; finishedAt: string | null }
>

/** A release as a list shows it: with where it ran. */
export interface ListedRelease extends ReleaseView {
    ran: {
        /** The newest run in each environment, newest first: of this build where there is one there. */
        runs: Array<{
            id: string
            number: number
            status: RunStatus
            releaseRevision: number | null
            environment: { id: string; name: string }
        }>
        /** It has runs, and none of them is in an environment. */
        onlyWithoutEnvironment: boolean
        /** One of its runs has not finished. */
        unfinished: boolean
        /** It has more runs than were looked at. */
        olderRunsNotRead: boolean
    }
}

/** A release as a person sends it: each field by its key. */
export interface NewRelease {
    tag: string
    type?: string
    commit?: string
    ref?: string
    url?: string
    fields?: Record<string, unknown>
}

/** What was made of a release sent by hand, and what is to be known of it. */
export interface CreatedRelease {
    outcome: 'created' | 'unchanged' | 'updated' | 'status_changed' | 'reannounced'
    release: ReleaseView
    warnings: Array<{ field: string; message: string; words?: Words }>
}

/** A change as the server shows it: what it says is text from outside. */
export interface ReleaseChangeView {
    sha: string
    message: string
    author: { name: string; login: string | null } | null
    pr: number | null
    prUrl: string | null
    issues: string[]
    committedAt: string | null
}

export interface ReleaseEventView {
    id: number
    type: ReleaseEventType
    actor: string
    payload: Record<string, unknown>
    createdAt: string
}

/** Which releases to list: all when empty. */
export interface ReleaseFilter {
    type?: string
    /** Release statuses; the server says which are not one. */
    status?: readonly string[]
    q?: string
}

/** What to leave out of an export, besides connections, which always are (04 §17.1). */
export interface ExportRequest {
    kind: 'grant.project' | 'grant.template'
    choices: { channelTargets?: boolean; users?: boolean; variables?: string[]; repos?: string[] }
    /** A template's (14 §2.2). */
    metadata?: { id: string; name: string; version: string; description: string }
    docs?: { summary?: string; readme?: string }
    /** The revision the choices were made from: the server refuses to export another (409). */
    revision?: number
}

/** One of the organization's connections, as every member may see it: never a secret's value. */
export interface ConnectionSummary {
    id: string
    kind: string
    /** The connector's name, such as GitHub. */
    kindName: string
    name: string
    status: 'pending' | 'ok' | 'degraded' | 'error' | 'disabled'
}

/** A value a project keeps of a secret, as it may be shown: never the value. */
export interface ProjectSecretValue {
    id: string
    connectionId: string
    name: string
    version: number
    fingerprint: string
    updatedAt: string
    updatedBy: string | null
    /** What the account calls itself: its own choice. */
    updatedByName: string | null
    /** Only to who may manage access to the project. */
    updatedByEmail: string | null
}

/** A connection a project may keep values for, as they would be sent from it. */
/** What the server says of setting or deleting a value; it judges each change again. */
export type SecretChange = 'allowed' | 'step_up' | 'protected'

export interface ProjectSecretConnection {
    id: string
    name: string
    /** `value`: actions send what is kept to `address`. `address`: it is itself where channels post. */
    keeps: 'value' | 'address'
    address: string | null
    rowVersion: number
    /** The names the connection keeps a secret of itself. */
    secrets: string[]
    /** False: the project may no longer use it, so what is kept for it is sent nowhere. */
    allowed: boolean
    /** Of an address: whether a webhook URL may be set or deleted here, under a name `places` lists or not. */
    change?: SecretChange
}

/** What became of a test card; `words` name `message` and `hint`. */
export interface ChannelTested {
    outcome: 'sent' | 'failed' | 'unknown'
    message: string
    hint?: string
    words?: Words | Joined
    retryAfterSeconds?: number
}

export interface ProjectSecretsView {
    items: ProjectSecretValue[]
    connections: ProjectSecretConnection[]
    places: { connectionId: string; name: string; change: SecretChange }[]
}

/** What a change says of the value it saw. */
export type SeenSecret = Pick<ProjectSecretValue, 'id' | 'version' | 'fingerprint'>

/** A connection whole: its settings, and of each secret only its name, version and fingerprint. */
export interface ConnectionView extends ConnectionSummary {
    config: Record<string, unknown>
    /** Every project may use it, also one that is created later. */
    everyProject: boolean
    /** For owners and admins: the projects that may use it, null for every project. */
    projectIds?: string[] | null
    /** Its actions are sent only to protected environments. */
    protectedOnly: boolean
    statusDetail: string | null
    /** Names the sentences of `statusDetail`, where the server has them. */
    statusWords?: Words | Joined
    connectorVersion: string
    lastCheckedAt: string | null
    rowVersion: number
    createdAt: string
    updatedAt: string
    /** Where the service sends this connection's events; null for a connector that takes none. */
    hookUrl: string | null
    /** In a list asked for one project: whether it may use this connection. */
    projectMayUse?: boolean
    secrets: Array<{ name: string; version: number; fingerprint: string; updatedAt: string }>
}

/** A setting a connector declares for its connections (11 §3). */
export interface ConnectionFieldSpec {
    key: string
    label: string
    help: string
    /** Names the sentence of `help`, where the server has one for it. */
    helpWords?: Words
    type: 'text' | 'url' | 'number' | 'list' | 'choice'
    required?: boolean
    options?: string[]
    example?: string
    /** The secrets sent to the address this field holds; `*` for those of any name. */
    sendsSecrets?: string[]
}

/** A sentence a connector says of its connections, with what names it. */
export interface Explained {
    help: string
    helpWords?: Words
}

/** A secret a connector declares for its connections. */
export interface ConnectionSecretSpec {
    name: string
    label: string
    help: string
    helpWords?: Words
    required?: boolean
    multiline?: boolean
}

/** A setting of an action of one kind of executor, as its connector declares it (11 §17.4). */
export interface ExecutorSettingView {
    key: string
    label: string
    help: string
    type: 'text' | 'number' | 'boolean' | 'choice' | 'map' | 'group' | 'list'
    required?: boolean
    multiline?: boolean
    /** What leaving it out means. */
    default?: unknown
    /** A value to show in the empty field. */
    example?: unknown
    options?: string[]
    /** The project's sources give it where it is left out. */
    fromSource?: { kind: string; field: string; matching?: string }
    /** Of use only while the choice `key` beside it is one of `is`. */
    when?: { key: string; is: string[] }
    /** Of a `group`, or of each entry of a `list`. */
    fields?: ExecutorSettingView[]
    /** The list of the connection that offers values, and which setting each of its params is. */
    lookup?: { resource: string; params?: Record<string, string> }
}

/** What a connection offers to choose from. */
export interface LookupList {
    items: Array<{
        value: string
        label: string
        description?: string
        /** Of a list of what a target takes: whether it refuses a request without this one, or may. */
        input?: { mustSend?: true; mustSendUnknown?: true }
    }>
    /** Some may be missing. */
    incomplete: boolean
    /** With `incomplete`: every item is named here; only what is said of some could not be told. */
    itemsWhole?: true
    /** Why what the list is of cannot be used, and what to do. */
    unusable?: string
    /** Names the sentence of `unusable`, where the server has one for it. */
    unusableWords?: Words
}

/** A kind of executor an action may use. */
export interface ExecutorKindView {
    kind: string
    name: string
    description?: string
    /** What its mapping is sent as, and what Grant adds to it by itself (`adds`, unless `setting` is off). */
    mapping?: {
        target: string
        valueType: 'string' | 'json'
        maxKeys?: number
        adds?: Array<{ key: string; setting: string }>
        /** The list that says what the target takes; `params` as for a setting's `lookup`. */
        lookup?: { resource: string; params?: Record<string, string> }
    }
    settings?: ExecutorSettingView[]
}

/** A kind of connection this server offers, and what its form asks for (null: none from here). */
export interface ConnectorKindView {
    kind: string
    name: string
    version: string
    capabilities: string[]
    executorKinds: string[]
    executors?: ExecutorKindView[]
    connection: {
        fields: ConnectionFieldSpec[]
        secrets: ConnectionSecretSpec[]
        otherSecrets?: Explained
        endpoint?: Explained
        setup: { kind: 'form' }
        /** Projects may keep, of their own, the addresses its webhook channels post to. */
        keepsAddresses?: boolean
    } | null
}

/** What the organization requires, whatever a project's document says (12 §16). */
export interface Guardrails {
    minApprovalsOnProtected: number
    preventSelfApprovalOnProtected: boolean
    requireApprovalForProtectedScope: boolean
}

/** What testing a connection found: each check says what is wrong and how to fix it. */
export interface ConnectionTest {
    status: 'ok' | 'degraded' | 'error'
    checks: Array<{ id: string; status: 'ok' | 'warn' | 'fail'; message: string; words?: Words | Joined }>
    checkedAt: string
    /** False when the connection changed while it was tested: the result is not its status. */
    recorded: boolean
    connection?: ConnectionView
}

/** Settings and secrets as a form sends them: a secret's null removes it. */
export interface ConnectionWrite {
    name?: string
    config?: Record<string, unknown>
    secrets?: Record<string, string | null>
    /** How many values that projects keep a change of address removes, as the refusal before it said. */
    confirmRemovedProjectSecrets?: number
    /** The projects that may use it, null for every project. */
    projectIds?: string[] | null
    protectedOnly?: boolean
    /** With tighter limits: the code of what the refusal before said they stop. */
    confirmStoppedUses?: string
}

/** One place of a published configuration that tighter limits would stop. */
export interface StoppedUse {
    kind: 'source' | 'health' | 'input' | 'action' | 'channel'
    /** Of the source, environment, action or channel; an input's is its action's. */
    id: string
    input?: string
    /** The environments lost, where others still go through. */
    environments?: string[]
}

/** What the refusal `connection.limits_stop_uses` says would stop. */
export interface ConnectionStops {
    projects: Array<{ id: string; slug: string; name: string; uses: StoppedUse[] }>
    /** Projects that use the connection past the most looked into for one answer. */
    unread: number
    /** Projects newly not allowed that keep secrets for it. */
    keptSecretProjects: number
}

export interface Imported {
    project: Project
    /** The draft the project was given. */
    draft: Pick<Draft, 'id' | 'draftVersion'>
    unboundConnections: string[]
    secrets: string[]
    /** What publishing says of the new draft, at its own paths: it refuses errors and asks about warnings. */
    errors: ConfigIssue[]
    warnings: ConfigIssue[]
}

/** What publishing or approving did: published now, or waiting for someone else's approval. */
export type PublishOutcome =
    | { status: 'published'; revisionId: string; number: number }
    | { status: 'pending_approval'; revisionId: string; detail: string; words?: Words }

export interface LoginProvider {
    id: string
    name: string
}

export interface Meta {
    version: string
    edition: string
    /** The config document version this server writes (03 §20). */
    configSchemaVersion: number
    setupRequired?: boolean
    auth?: { providers: LoginProvider[]; passkey: boolean }
}

export interface LegacyReleaseRepository {
    project: string
    /** For each release type, the field that takes the artifact. */
    artifactField: Record<string, string>
}

/** The settings of the older release route. Of the secret, only that it is set. */
export interface LegacyReleaseSettings {
    repositories: Record<string, LegacyReleaseRepository>
    /** False: what is saved cannot be read, and saving replaces it. */
    readable: boolean
    secret: { version: number; fingerprint: string; updatedAt: string } | null
    /** What a save of the repositories sends back, or null when the answer had none that can be used. */
    etag: string | null
}

/** Grant's ETag of those settings, as a compressing proxy may hand it on: `W/`, or a suffix (`-gzip`). */
function settingsTag(etag: string | null) {
    const own = etag?.match(/^(?:W\/)?"([0-9a-f]{64}|none)(?:-[a-z]+)?"$/)

    return own ? `"${own[1]}"` : null
}

export interface Me {
    user: { id: string; email: string; name: string; isInstanceAdmin: boolean }
    organizations: Array<{ id: string; name: string; slug: string }>
    activeOrganizationId: string | null
    /** The organization the dashboard works in, as the server decides it (09 D-09.7). */
    workingOrganizationId: string | null
    /** What the person may do there (12 §12.3). */
    permissions: Permission[]
}

/** One thing the audit log records, as the page shows it. */
export interface AuditItem {
    id: string
    /** ISO 8601 time. */
    at: string
    /** One of `AUDIT_ACTIONS`, or a newer server's action the page does not know. */
    action: string
    actor: { type: string; id: string; name: string | null }
    subject: { type: string; id: string; name?: string }
    project: { id: string; slug: string; name: string } | null
    /** Only for someone with `audit.read` in the organization; absent for a project reader. */
    ip?: string | null
    userAgent?: string | null
    payload: Record<string, unknown>
}

export interface AuditPage {
    items: AuditItem[]
    nextCursor: string | null
}

/** What the audit list can be narrowed by. */
export interface AuditFilter {
    project?: string
    actor?: string
    action?: string
    from?: string
    to?: string
}

export interface Project {
    id: string
    slug: string
    name: string
    /** The list says it; the answer to a new project does not. An archived one starts nothing new. */
    archived?: boolean
}

export interface ApiTokenView {
    id: string
    kind: 'ci' | 'pat'
    projectId: string | null
    name: string
    /** `grant_ci_7Hq2…a1B2` */
    display: string
    scopes: string[]
    expiresAt: string
    lastUsedAt: string | null
    lastUsedIp: string | null
    revokedAt: string | null
    createdAt: string
}

export interface NewToken {
    project: string
    name: string
    scopes: string[]
    expiresInDays: number
}

/** What an invitation link offers the signed-in person, as far as its organization tells. */
export interface InvitationOffer {
    organization: { id: string; name: string }
    email: string
    role: string
    invitedBy: string | null
    expiresAt: string
    /** The signed-in person is a member already: there is nothing to accept. */
    member: boolean
}

export interface JoinedInvitation {
    organization: { id: string; name: string }
    role: string
}

/** The roles an organization's members can have, as its routes name them. */
export const ORG_ROLES = ['owner', 'admin', 'member'] as const
export type OrgRole = (typeof ORG_ROLES)[number]

/** One person in the organization, as its owners and admins list them. */
export interface MemberView {
    /** The membership, which the organization routes take. */
    id: string
    userId: string
    name: string
    email: string
    role: string
}

/** A person's roles in a project, as the server holds them. */
export interface ProjectAccessView {
    userId: string
    /** The account's name and email; null once the account is gone. */
    name: string | null
    email: string | null
    roles: ProjectRole[]
    expiresAt: string | null
    grantedBy: string | null
    grantedByName: string | null
    grantedAt: string
}

/** What a write to a person's roles answered, with what the roles allow. */
export interface ProjectAccessGrant extends ProjectAccessView {
    permissions: Permission[]
}

/** One member found by the exact email address, for a project admin who may not list the members. */
export interface ProjectAccessPerson {
    userId: string
    name: string
    email: string
}

/** The member row Better Auth answers `update-member-role` and `leave` with. */
export interface MemberRow {
    id: string
    userId: string
    organizationId: string
    role: string
    createdAt: string
}

/** The signed-in person who left, as Better Auth answers `leave`. */
export interface MemberLeft extends MemberRow {
    user: { id: string; name: string; email: string; image?: string | null }
}

/** What Better Auth answers `remove-member` with. */
export interface MemberRemoved {
    member: MemberRow
}

/** An open invitation; its link is sent only when it is made. */
export interface InvitationView {
    id: string
    email: string
    role: string
    invitedBy: string | null
    /** False once whoever sent it may no longer give its role: the link no longer works. */
    usable: boolean
    expiresAt: string
    createdAt: string
}

export interface NewInvitation {
    email: string
    role: OrgRole
}

/** A field an action asks for, without what only the server works out. */
export interface LinkInput {
    key: string
    label: string
    type: string
    help: string
    required: boolean
    /** Shown or not by a condition. */
    conditional: boolean
    /** A run can be started with it; the server refuses the others even when empty. */
    supported: boolean
    default: string | number | boolean | string[] | null
    options: Array<{ value: string; label: string }>
}

export type RunInputs = Record<string, string | number | boolean | string[]>

/** What a chat link opens (`GET /api/v1/links/{token}`): what was pressed, as it stands now. */
export interface LinkView {
    link: { id: string; expiresAt: string }
    organizationId: string
    requester: { id: string; name: string; email: string }
    project: { id: string; slug: string; name: string }
    release: { id: string; tag: string; version: string; type: string; status: string; revision: number }
    /** The release's revision the card showed. */
    pressedRevision: number
    configRevisionId: string | null
    action: { id: string; label: string; style: string; inputs: LinkInput[] } | null
    environment: { id: string; name: string; protected: boolean; color: ColorToken } | null
    outdated: 'release_changed' | 'action_unavailable' | 'config_invalid' | 'project_archived' | null
}

export interface RunRequest {
    releaseId: string
    releaseRevision: number
    actionId: string
    environmentId: string | null
    /** The published configuration's id. */
    rev: string
    reason?: string
    inputs?: RunInputs
}

export interface RunSummary {
    id: string
    number: number
    status: string
}

/** A run as a refusal names it: the one that holds a lock, or that bars another run. */
export interface RunRefusing {
    id: string
    number: number
    status: RunStatus
}

/** What a rule says of an action. `words` is there where the reason is Grant's, not the rule writer's. */
export interface RuleSaid {
    ruleId: string
    reason: string
    words?: Words
}

/** Why a button cannot be pressed by this person now. */
export type Blocked = { title: string; detail: string; words?: Words } & (
    | { code: 'auth.forbidden'; permission: 'action.run' }
    | { code: 'run.not_in_run_list'; teamsOnly?: true }
    | { code: 'run.rule_blocked'; reasons: RuleSaid[] }
    /** The action's own condition could not be evaluated. */
    | { code: 'run.unavailable' }
    | { code: 'run.freeze_active'; freezeReason: string | null; freezeEndsAt: string | null }
    | { code: 'run.lock_conflict'; holder: RunRefusing }
    | { code: 'run.rerun_not_allowed'; blockedBy: RunRefusing }
)

/** One action of a release in one environment, as it stands for the person who reads it. */
export interface ActionOffer {
    id: string
    label: string
    style: 'primary' | 'default' | 'danger'
    dangerous: boolean
    recommended: boolean
    recommendReason: string | null
    warnings: RuleSaid[]
    inputs: LinkInput[]
    /** What a press sends as `X-Grant-Confirm`, and what the person types first; null sends none. */
    confirm:
        | null
        | { kind: 'dialog'; headerValue: 'yes' }
        | { kind: 'typed'; expected: string; headerValue: string }
    reasonRequired: boolean
    stepUp: boolean
    /** 0 when no approval follows. */
    approvalsRequired: number
    blocked: Blocked | null
    /** Others do not see this action at all: said to people who configure the project. */
    hidden?: true
}

/** The run that succeeded and ended last in an environment, of any release. Not what is deployed there. */
export interface LastSucceeded {
    /** `releaseRevision` is the build of its release it was of; null for a run that kept none. */
    run: { id: string; number: number; finishedAt: string; releaseRevision: number | null }
    /** `tag` and `version` are null where Grant does not have the release. */
    release: { id: string; tag: string | null; version: string | null }
}

export interface ActionPlace {
    environment: {
        id: string
        name: string
        protected: boolean
        color: ColorToken
        order: number
    } | null
    lastSucceeded: LastSucceeded | null
    /** Set when nothing can be offered here at all. */
    blocked: { code: 'run.policy_unavailable'; title: string; detail: string; words?: Words } | null
    /** Recommended first, then as the configuration orders them. */
    actions: ActionOffer[]
}

/** `GET /api/v1/releases/{id}/actions`: what can be pressed on a release. It advises; `POST /runs` decides. */
export interface ReleaseActions {
    releaseId: string
    releaseRevision: number
    configRevisionId: string
    places: ActionPlace[]
    /** Says that actions may be missing. */
    incomplete: string | null
    /** The sentences `incomplete` joins. */
    incompleteWords?: Words[]
}

/** A run in a list. */
export interface ListedRun {
    id: string
    number: number
    status: RunStatus
    action: { id: string; label: string }
    environment: { id: string; name: string } | null
    /** The `revision` of the release it was admitted for; null for a run that kept none. */
    releaseRevision: number | null
    requester: { id: string; name: string | null }
    createdAt: string
    /** Where it is at its provider, once sent. */
    external: { id: string | null; url: string | null } | null
}

export type RunSource = 'web' | 'chat' | 'api' | 'agent'

/** A run in a project's list of runs, which says more than a release's page needs. */
export interface RunRow extends ListedRun {
    source: RunSource
    startedAt: string | null
    finishedAt: string | null
    /** Of a run with no `startedAt`: whether it never ran, has not yet, or Grant does not know. */
    unstarted: RunUnstarted | null
    /** It may have been sent, with no run yet to show for it. The events say how that went. */
    dispatchUncertain: boolean
    approvals: { required: number; recorded: number }
    /** `tag` is null when Grant does not have the release. */
    release: { id: string; tag: string | null; version: string | null }
}

/** A run on the overview, with the project it belongs to and when it last moved. */
export interface OverviewRun extends RunRow {
    project: { id: string; slug: string; name: string }
    updatedAt: string
    expiresAt: string | null
}

/** Something that waits for the reader on the overview. */
export type OverviewNeed =
    | { kind: 'approval' | 'hand_work' | 'failed' | 'stalled'; since: string; run: OverviewRun }
    | {
          kind: 'config_approval'
          since: string
          project: { id: string; slug: string; name: string }
          revisionId: string
          submittedBy: { id: string; name: string | null } | null
      }

export interface OverviewNeeds {
    /** Longest waiting first. */
    items: OverviewNeed[]
    /** More waits than are shown, or some could not be read. */
    more: boolean
}

export interface OverviewRunning {
    /** Newest first. */
    items: OverviewRun[]
    more: boolean
}

/** One place of a project on the overview, as the matrix gives it. */
export interface OverviewPlace {
    id: string
    name: string
    color: string | null
    protected: boolean
    /** The run that succeeded here last, and its release. */
    lastSucceeded: {
        run: { id: string; number: number; finishedAt: string }
        release: { id: string; tag: string | null; version: string | null }
    } | null
    /** The run asked for here last, whatever came of it. */
    newest: { id: string; number: number; status: RunStatus; createdAt: string } | null
}

export interface OverviewProject {
    id: string
    slug: string
    name: string
    /** Its published places, in order; none when it has published nothing. */
    environments: OverviewPlace[]
}

export interface OverviewEnvironments {
    items: OverviewProject[]
    nextCursor: string | null
}

/** What the list of a project's runs can be narrowed by, as the API names it. */
export interface RunFilter {
    status?: string
    actionId?: string
    environmentId?: string
    /** One or more sources, separated by commas. */
    source?: string
    requester?: string
    /** Times with their zone: created at `since` or later, and before `until`. */
    since?: string
    until?: string
}

/** Who asked for a project's newest runs; `more` says that some may be missing. */
export interface RunFilters {
    requesters: { items: Array<{ id: string; name: string | null }>; more: boolean }
}

type Scalar = string | number | boolean

export interface RunDecision {
    by: { id: string; name: string | null }
    decision: 'approved' | 'rejected'
    comment: string | null
    at: string
}

/** One run as its page shows it (`GET /api/v1/projects/{project}/runs/{number}`). */
export interface RunDetail extends RunRow {
    project: { id: string; slug: string; name: string }
    environment: { id: string; name: string; protected: boolean | null } | null
    release: RunRow['release'] & { commitSha: string | null }
    reason: string | null
    /** A secret input is left out. Null when nothing says which inputs were secret. */
    inputs: Array<{ key: string; label: string; value: Scalar | Array<Scalar | null> | null }> | null
    /** The release was built again since: approving is refused. */
    releaseChanged: boolean
    executor: ExecutorKind | null
    resultMode: ResultMode | null
    timeoutAt: string | null
    updatedAt: string
    result: {
        conclusion?: string
        providerStatus?: string
        note?: string
        links?: Array<{ label?: string; url?: string }>
        error?: {
            code?: string
            message?: string
            hint?: string
            words?: Words | Joined
            providerStatus?: Scalar
        }
    } | null
    /** Of a run a person finishes: its steps, once it has started. */
    checklist?: {
        instructions: string
        items: Array<{
            id: string
            text: string
            required: boolean
            ticked: { by: { id: string; name: string | null }; at: string } | null
        }>
        completedBy: 'requester' | 'runners' | string[]
        requireAllRequired: boolean
        /** What the reader may send, while the run is under way. */
        mine: {
            canTick: boolean
            canFinish: boolean
            canSucceed: boolean
            /** Why it would not be taken as succeeded, and so why anything else false here is refused. */
            blocked: { code: string; title: string; words?: Words; reason?: 'ACTION_UNPUBLISHED' } | null
        } | null
    } | null
    /** Null for a run that asked for none. */
    approval: {
        required: number
        /** Of the approvals recorded, those that still count. Null once the run does not wait. */
        counting: number | null
        expiresAt: string | null
        decisions: RunDecision[]
        approvers: { roles: string[]; named: number } | null
        /** What the reader may decide, while the run waits. */
        mine?: {
            canApprove: boolean
            canReject: boolean
            /** Why approving is refused, or else why rejecting is. */
            blocked: RunBlocked | null
            rejectBlocked: RunBlocked | null
        } | null
    } | null
}

/** Why a decision is refused to the reader: of approving, or else of rejecting. */
export interface RunBlocked {
    code: string
    title: string
    words?: Words
    freezeReason?: string | null
    freezeEndsAt?: string | null
    /** Of `approval.duplicate`: what they had decided. */
    decision?: 'approved' | 'rejected'
}

/** What a person sends about a run, as the address and the body of each say it. */
export type RunPress =
    | { kind: 'approve'; comment?: string }
    | { kind: 'reject'; comment: string }
    | { kind: 'cancel'; comment?: string; confirmMayStillBeRunning?: boolean }
    | { kind: 'checklist'; itemId: string; checked: boolean }
    | { kind: 'finish'; status: 'succeeded' | 'failed'; note?: string }

export interface RunEvent {
    id: number
    type: RunEventType
    fromStatus: RunStatus | null
    toStatus: RunStatus | null
    actor: string
    by: { id: string; name: string | null } | null
    payload: Record<string, unknown>
    createdAt: string
}

/** A run with its latest events, oldest first. */
export interface RunAnswer {
    run: RunDetail
    events: RunEvent[]
    olderEvents: boolean
}

/** 4xx answers that may pass when asked again: a timeout, and too many requests. */
const PASSING = [408, 429]

/**
 * Whether an answer is refused, so that asking again cannot help: a 4xx that will not change (not found,
 * forbidden or invalid), or one the client itself refused (status 0, such as an ETag a proxy removed). A
 * network failure is no `ApiError`, so it is not refused.
 */
export const isRefused = (error: unknown) =>
    error instanceof ApiError &&
    (error.status === 0 || (error.status >= 400 && error.status < 500 && !PASSING.includes(error.status)))

/** A refusal because what was asked about is not there. */
export const isNotFound = (error: unknown) => error instanceof ApiError && error.code === 'not_found'

/**
 * Whether a query tries again, up to three times: not after a refusal, so the page says so at once instead
 * of after several seconds.
 */
export const retryUnlessRefused = (failures: number, error: unknown) => failures < 3 && !isRefused(error)

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>

/** The error a response carries: a problem from Grant, Better Auth's `{code, message}`, or the status alone. */
export async function errorOf(response: Response): Promise<ApiError> {
    let body: { code?: unknown; detail?: unknown; message?: unknown; hint?: unknown } = {}

    try {
        const parsed: unknown = await response.json()

        // `null`, a list or a bare value is no problem document either.
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            body = parsed
        }
    } catch {
        // Not JSON: say what the server answered.
    }

    const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : undefined)

    const said = text(body.detail) ?? text(body.message)
    const error = new ApiError(
        response.status,
        text(body.code) ?? `http.${response.status}`,
        said ?? `The server answered ${response.status}. Try again.`,
        text(body.hint),
        body as Record<string, unknown>
    )
    if (!said) error.terms = { key: 'server.answered', values: { status: response.status } }
    const after = response.headers.get('retry-after')
    if (after && /^\d+$/.test(after)) error.retryAfter = Number(after)

    return error
}

/**
 * For a request sent just after a confirmation. The database's clock may not have reached the start of the
 * new session yet, which is answered with 503 `auth.clock_skew` and saves nothing: it is sent once more,
 * after the wait the server asks for, if still `wanted` then.
 */
export async function pastClockSkew<T>(
    send: () => Promise<T>,
    wanted: () => boolean,
    wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
): Promise<T> {
    try {
        return await send()
    } catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'auth.clock_skew') throw error

        await wait((error.retryAfter ?? 5) * 1000)
        if (!wanted()) throw error

        return send()
    }
}

export function createApi(fetcher: Fetch = (input, init) => fetch(input, init)) {
    async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
        return (await send<T>(path, init)).body
    }

    /** The answer and its ETag, for the revisions written with If-Match (09 D-09.26). */
    async function send<T>(
        path: string,
        init: RequestInit = {}
    ): Promise<{ body: T; etag: string | null; headers: Headers }> {
        const response = await fetcher(path, {
            ...init,
            credentials: 'same-origin',
            headers: {
                ...(init.body !== undefined && { 'content-type': 'application/json' }),
                ...init.headers
            }
        })

        if (!response.ok) {
            throw await errorOf(response)
        }

        return {
            body: (response.status === 204 ? undefined : await response.json()) as T,
            etag: response.headers.get('etag'),
            headers: response.headers
        }
    }

    /** The answer, or null when the server says there is none (`code`). */
    async function orNull<T>(code: string, read: () => Promise<T>): Promise<T | null> {
        try {
            return await read()
        } catch (error) {
            if (error instanceof ApiError && error.code === code) {
                return null
            }

            throw error
        }
    }

    /** An answer that must carry an ETag: without one, nothing can be written over it safely. */
    function tagged<T>({ body, etag }: { body: T; etag: string | null }): { draft: T; etag: string } {
        // Grant's own ETag, `"<revision>.<version>"`, as a compressing proxy may hand it on: weakened
        // (`W/`, nginx) or with a suffix (`-gzip`, Apache). Its value is still the version Grant sent, which
        // Grant compares strongly, so the page sends that back.
        const own = etag?.match(/^(?:W\/)?"([^"]+\.\d+)(?:-[a-z]+)?"$/)

        if (!own) {
            const changed = etag !== null && etag !== ''
            const error = new ApiError(
                0,
                'etag.missing',
                changed
                    ? `A proxy changed Grant’s ETag (${etag}), so the draft cannot be changed safely.`
                    : 'Grant answered without an ETag, so the draft cannot be changed safely.',
                'Check that no proxy between you and Grant removes or rewrites the ETag header (compression can).'
            )
            error.terms = changed
                ? {
                      key: 'etag.changed',
                      values: { etag: etag ?? '' },
                      hintKey: 'etag.hint'
                  }
                : { key: 'etag.missing', hintKey: 'etag.hint' }

            throw error
        }

        return { draft: body, etag: `"${own[1]}"` }
    }

    const secretsPath = (project: string, ...rest: string[]) =>
        [`${API_BASE_PATH}/projects/${encodeURIComponent(project)}/secrets`]
            .concat(rest.map(encodeURIComponent))
            .join('/')

    const configPath = (project: string, rest = '') =>
        `${API_BASE_PATH}/projects/${encodeURIComponent(project)}/config${rest}`

    const post = <T>(path: string, body: unknown, headers: Record<string, string> = {}) =>
        call<T>(path, { method: 'POST', body: JSON.stringify(body), headers })

    return {
        meta: () => call<Meta>(`${API_BASE_PATH}/meta`),
        /** The signed-in person, or null when nobody is. */
        async me(): Promise<Me | null> {
            try {
                return await call<Me>(`${API_BASE_PATH}/me`)
            } catch (error) {
                if (error instanceof ApiError && error.status === 401) {
                    return null
                }

                throw error
            }
        },
        checkSetup: (token: string) =>
            call<{ expiresAt: string }>(`${API_BASE_PATH}/setup`, {
                headers: { authorization: `Bearer ${token}` }
            }),
        finishSetup: (token: string, organization: { name: string; slug: string }) =>
            post<{ organization: { id: string } }>(
                `${API_BASE_PATH}/setup`,
                { organization },
                { authorization: `Bearer ${token}` }
            ),
        /**
         * Where to send the browser to sign in with `provider`: back to `callbackURL`, or on a provider
         * error to `errorCallbackURL` with `?error=`.
         */
        async signInUrl(
            provider: LoginProvider,
            callbackURL: string,
            errorCallbackURL = '/login'
        ): Promise<string> {
            // GitHub, Google and generic OIDC all sign in here; Better Auth answers with the provider's URL.
            const { url } = await post<{ url: string }>('/api/auth/sign-in/social', {
                provider: provider.id,
                callbackURL,
                errorCallbackURL
            })

            return url
        },
        signOut: () => post<unknown>('/api/auth/sign-out', {}),
        /** Every project of the organization, by slug, fetched a page at a time. */
        async projects(): Promise<Project[]> {
            const all: Project[] = []
            let cursor: string | null = null

            do {
                const page: { items: Project[]; nextCursor: string | null } = await call(
                    `${API_BASE_PATH}/projects?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
                )

                all.push(...page.items)
                cursor = page.nextCursor
            } while (cursor)

            return all
        },
        /** What waits for the reader: approvals, config changes and runs to finish, longest waiting first. */
        overviewNeedsYou: () => call<OverviewNeeds>(`${API_BASE_PATH}/overview/needs-you`),
        /** The runs queued or running now, newest first. */
        overviewRunning: () => call<OverviewRunning>(`${API_BASE_PATH}/overview/running`),
        /** A page of non-archived projects with their places and what is there now, by slug. */
        overviewEnvironments: (cursor?: string | null) =>
            call<OverviewEnvironments>(
                `${API_BASE_PATH}/overview/environments${
                    cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''
                }`
            ),
        createProject: (project: { slug: string; name: string }) =>
            post<Project>(`${API_BASE_PATH}/projects`, project),
        /**
         * The published configuration as an export (03 §21.1), which import reads: the file, and the revision
         * it was made from (`X-Grant-Revision`), null when not said.
         */
        async exportProject(project: string, request: ExportRequest) {
            const { body, headers } = await send<Record<string, unknown>>(
                `${API_BASE_PATH}/projects/${encodeURIComponent(project)}/export`,
                { method: 'POST', body: JSON.stringify(request) }
            )
            const revision = Number(headers.get('x-grant-revision'))

            return { envelope: body, revision: Number.isInteger(revision) && revision > 0 ? revision : null }
        },
        /** For the owners of the one organization the older release route serves (404, 403 otherwise). */
        async legacyRelease(): Promise<LegacyReleaseSettings> {
            const { body, etag } = await send<Omit<LegacyReleaseSettings, 'etag'>>(
                `${API_BASE_PATH}/legacy-release`
            )

            return { ...body, etag: settingsTag(etag) }
        },
        /** Over the version read; answers what is saved then, and its ETag. */
        async saveLegacyRelease(repositories: LegacyReleaseSettings['repositories'], etag: string) {
            const saved = await send<Pick<LegacyReleaseSettings, 'repositories'>>(
                `${API_BASE_PATH}/legacy-release`,
                { method: 'PUT', body: JSON.stringify({ repositories }), headers: { 'if-match': etag } }
            )

            return { repositories: saved.body.repositories, etag: settingsTag(saved.etag) }
        },
        setLegacyReleaseSecret: (value: string) =>
            call<unknown>(`${API_BASE_PATH}/legacy-release/secret`, {
                method: 'PUT',
                body: JSON.stringify({ value })
            }),
        /** The organization's connections, by name. With `project`, each says if that one may use it. */
        connections: async (project?: string) => {
            const asked = project === undefined ? '' : `?${new URLSearchParams({ project })}`

            return (await call<{ items: ConnectionView[] }>(`${API_BASE_PATH}/connections${asked}`)).items
        },
        /** One list a connection offers to choose from, such as repositories. */
        lookup: (connection: string, resource: string, query: Record<string, string>) =>
            call<LookupList>(
                `${API_BASE_PATH}/connections/${encodeURIComponent(connection)}/lookup/${encodeURIComponent(resource)}?${new URLSearchParams(query)}`
            ),
        /** The kinds of connection this server offers. */
        connectorKinds: async () =>
            (await call<{ items: ConnectorKindView[] }>(`${API_BASE_PATH}/connections/kinds`)).items,
        /** The kinds of executor an action can use: each connection's, and those that need none. */
        executorKinds: () =>
            call<{ items: ConnectorKindView[]; localExecutors?: ExecutorKindView[] }>(
                `${API_BASE_PATH}/connections/kinds`
            ),
        connection: (id: string) =>
            call<ConnectionView>(`${API_BASE_PATH}/connections/${encodeURIComponent(id)}`),
        createConnection: (write: ConnectionWrite & { kind: string; name: string }) =>
            post<ConnectionView>(`${API_BASE_PATH}/connections`, write),
        /** A change made from the `rowVersion` read: a change since, and it is refused (409). */
        updateConnection: (id: string, rowVersion: number, write: ConnectionWrite) =>
            call<ConnectionView>(`${API_BASE_PATH}/connections/${encodeURIComponent(id)}`, {
                method: 'PATCH',
                body: JSON.stringify({ rowVersion, ...write })
            }),
        /** Reaches the provider with the stored credentials; records what it found, not an edit. */
        testConnection: (id: string) =>
            post<ConnectionTest>(`${API_BASE_PATH}/connections/${encodeURIComponent(id)}/test`, {}),
        deleteConnection: (id: string) =>
            call<void>(`${API_BASE_PATH}/connections/${encodeURIComponent(id)}`, { method: 'DELETE' }),
        /** The built-in templates Grant ships with. */
        templates: () => call<{ items: TemplateSummary[] }>(`${API_BASE_PATH}/templates`),
        /** One built-in template as the export to check and import. */
        template: (id: string) =>
            call<TemplateExport>(`${API_BASE_PATH}/templates/${encodeURIComponent(id)}`),
        /** What an export holds and would run; nothing is imported. */
        checkImport: (envelope: unknown) =>
            post<ImportCheck>(`${API_BASE_PATH}/projects/import/check`, { envelope }),
        /** A new project, with the export as its draft and the values chosen for its placeholders. */
        importProject: (request: {
            envelope: unknown
            project: { slug: string; name: string }
            bindings: Record<string, string | string[] | null>
            reviewedRisks: true
        }) => post<Imported>(`${API_BASE_PATH}/projects/import`, request),
        projectSecrets: (project: string) => call<ProjectSecretsView>(secretsPath(project)),
        /** The value goes to the address of the connection as it was at `connectionRowVersion`. */
        setProjectSecret: (
            project: string,
            connectionId: string,
            name: string,
            write: { value: string; connectionRowVersion: number; replaces: SeenSecret | null }
        ) =>
            call<ProjectSecretValue>(secretsPath(project, connectionId, name), {
                method: 'PUT',
                body: JSON.stringify(write)
            }),
        deleteProjectSecret: (
            project: string,
            connectionId: string,
            name: string,
            { id, version, fingerprint }: SeenSecret
        ) => {
            const seen = new URLSearchParams({ id, version: String(version), fingerprint })

            return call<void>(`${secretsPath(project, connectionId, name)}?${seen}`, { method: 'DELETE' })
        },
        /** A page of a project's releases, newest first. */
        releases: (project: string, filter: ReleaseFilter, cursor?: string | null) => {
            const query = new URLSearchParams({ limit: '50' })

            if (filter.type) {
                query.set('type', filter.type)
            }

            if (filter.status && filter.status.length > 0) {
                query.set('status', filter.status.join(','))
            }

            if (filter.q?.trim()) {
                query.set('q', filter.q.trim())
            }

            if (cursor) {
                query.set('cursor', cursor)
            }

            return call<{ items: ListedRelease[]; nextCursor: string | null }>(
                `${API_BASE_PATH}/projects/${encodeURIComponent(project)}/releases?${query}`
            )
        },
        /** One release, its changes newest first, its project and its latest events, oldest first. */
        release: (id: string) =>
            call<{
                release: ReleaseView
                changes: ReleaseChangeView[]
                project: Project
                events: ReleaseEventView[]
                olderEvents: boolean
                /** By the published configuration. */
                deployments: ReleaseDeployments
            }>(`${API_BASE_PATH}/releases/${encodeURIComponent(id)}`),
        /** A release made by hand: created, or what is said of the one already there (200). */
        createRelease: (project: string, release: NewRelease) =>
            post<CreatedRelease>(
                `${API_BASE_PATH}/projects/${encodeURIComponent(project)}/releases`,
                release
            ),
        /** The published configuration, or null before the first publish. */
        config: (project: string) =>
            orNull('project.not_published', () => call<PublishedConfig>(configPath(project))),
        /** What the organization holds every configuration of the project to. */
        guardrails: (project: string) => call<Guardrails>(configPath(project, '/guardrails')),
        /** What the project still needs; `check: 'workflow'` also reads its GitHub workflow files. */
        setupChecklist: (project: string, check?: 'workflow') =>
            call<SetupChecklistAnswer>(
                `${API_BASE_PATH}/projects/${encodeURIComponent(project)}/setup-checklist${
                    check === 'workflow' ? '?check=workflow' : ''
                }`
            ),
        setProjectArchived: (project: string, archived: boolean) =>
            call<Project>(`${API_BASE_PATH}/projects/${encodeURIComponent(project)}`, {
                method: 'PATCH',
                body: JSON.stringify({ archived })
            }),
        projectPermissions: (project: string) =>
            call<{ permissions: Permission[] }>(
                `${API_BASE_PATH}/projects/${encodeURIComponent(project)}/me`
            ),
        revisionHistory: (project: string, cursor?: string) =>
            call<{ items: RevisionSummary[]; nextCursor: string | null }>(
                configPath(project, `/revisions${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`)
            ),
        revisionDocument: (project: string, id: string) =>
            call<RevisionDocument>(configPath(project, `/revisions/${encodeURIComponent(id)}`)),
        /** The open revision (a draft, or one waiting for approval) and its ETag, or null when there is none. */
        draft: (project: string) =>
            orNull('config.no_draft', async () => tagged(await send<Draft>(configPath(project, '/draft')))),
        /**
         * Writes the draft: over the ETag read, or, with none, opens one on the published revision the
         * document was built from (null before the first publish).
         */
        async saveDraft(
            project: string,
            document: unknown,
            from: { etag: string } | { baseRevisionId: string | null }
        ) {
            return tagged(
                await send<Draft>(configPath(project, '/draft'), {
                    method: 'PUT',
                    body: JSON.stringify(
                        'etag' in from ? { document } : { document, baseRevisionId: from.baseRevisionId }
                    ),
                    headers: 'etag' in from ? { 'if-match': from.etag } : {}
                })
            )
        },
        discardDraft: (project: string, etag: string) =>
            call<void>(configPath(project, '/draft'), { method: 'DELETE', headers: { 'if-match': etag } }),
        /** Checks a document the way publishing would. */
        checkConfig: (project: string, document: unknown) =>
            post<ConfigCheck>(configPath(project, '/validate'), { document }),
        checkStoredDraft: (project: string, etag: string) =>
            post<ConfigCheck>(configPath(project, '/validate'), {}, { 'if-match': etag }),
        /** Tries the rules of a document. With no release type, only what is wrong with them is said. */
        testRules: (project: string, document: unknown, releaseTypes: readonly string[], sample?: TriedTag) =>
            post<RuleTest>(`${API_BASE_PATH}/projects/${encodeURIComponent(project)}/rules/test`, {
                document,
                releaseTypes,
                ...(sample && { sample })
            }),
        /** One test card to a channel as it is saved, and what became of it. */
        testChannel: (project: string, channel: string) =>
            post<ChannelTested>(
                `${API_BASE_PATH}/projects/${encodeURIComponent(project)}/channels/${encodeURIComponent(channel)}/test`,
                {}
            ),
        /** Where an event picked by hand would go by the routes of a document. Nothing is posted. */
        testRoutes: (
            project: string,
            asked: {
                document: unknown
                event: TriedEvent
                status?: string
                releaseType: string
                environment?: string
                action?: string
            }
        ) => post<RouteTest>(`${API_BASE_PATH}/projects/${encodeURIComponent(project)}/routes/test`, asked),
        /** What announcing each tag would do, by the stored draft or the published configuration. */
        testTags: (
            project: string,
            test: {
                tags: string[]
                config: 'draft' | 'published'
                source: { kind: 'api' | 'manual' }
                /** The one release type to ask about, as a release made by hand names it. */
                type?: string
            }
        ) =>
            post<TagTest>(
                `${API_BASE_PATH}/projects/${encodeURIComponent(project)}/release-types/test`,
                test
            ),
        publishConfig: (
            project: string,
            etag: string,
            acknowledgeWarnings: boolean,
            confirmProductionValues?: string
        ) =>
            post<PublishOutcome>(
                configPath(project, '/publish'),
                { acknowledgeWarnings, confirmProductionValues },
                { 'if-match': etag }
            ),
        approveRevision: (
            project: string,
            revisionId: string,
            etag: string,
            acknowledgeWarnings: boolean,
            confirmProductionValues?: string
        ) =>
            post<PublishOutcome>(
                configPath(project, `/revisions/${encodeURIComponent(revisionId)}/approve`),
                { acknowledgeWarnings, confirmProductionValues },
                { 'if-match': etag }
            ),
        /** Sends a revision back with a reason; its author may send none, to withdraw it. */
        rejectRevision: (project: string, revisionId: string, etag: string, reason?: string) =>
            post<{ status: 'draft'; withdrawn: boolean }>(
                configPath(project, `/revisions/${encodeURIComponent(revisionId)}/reject`),
                reason === undefined ? {} : { reason },
                { 'if-match': etag }
            ),
        /** The token is sent only in the body. */
        viewInvitation: (id: string, token: string) =>
            post<InvitationOffer>(`${API_BASE_PATH}/invitations/${encodeURIComponent(id)}/view`, { token }),
        acceptInvitation: (id: string, token: string) =>
            post<JoinedInvitation>(`${API_BASE_PATH}/invitations/${encodeURIComponent(id)}/accept`, {
                token
            }),
        /** Who is in the organization, earliest first; for its owners and admins. */
        members: () => call<{ items: MemberView[] }>(`${API_BASE_PATH}/org/members`),
        /** Who holds which roles in a project, for its admins and the organization's owners and admins. */
        projectAccess: async (project: string) =>
            (
                await call<{ items: ProjectAccessView[] }>(
                    `${API_BASE_PATH}/projects/${encodeURIComponent(project)}/access`
                )
            ).items,
        /**
         * Replaces every role of one person at once, with an end or none. `onlyNew` is for someone thought
         * to hold none: refused (`access.changed`) if they were given some meanwhile.
         */
        setProjectAccess: (
            project: string,
            userId: string,
            roles: ProjectRole[],
            expiresAt: string | null,
            onlyNew?: boolean
        ) =>
            call<ProjectAccessGrant>(
                `${API_BASE_PATH}/projects/${encodeURIComponent(project)}/access/${encodeURIComponent(userId)}`,
                { method: 'PUT', body: JSON.stringify({ roles, expiresAt, ...(onlyNew && { onlyNew }) }) }
            ),
        /** Takes every role of one person away. */
        revokeProjectAccess: (project: string, userId: string) =>
            call<void>(
                `${API_BASE_PATH}/projects/${encodeURIComponent(project)}/access/${encodeURIComponent(userId)}`,
                { method: 'DELETE' }
            ),
        /** The one member with exactly this email address, for a project admin who may not list them. */
        findProjectPerson: (project: string, email: string) =>
            call<ProjectAccessPerson>(
                `${API_BASE_PATH}/projects/${encodeURIComponent(project)}/access/people?email=${encodeURIComponent(email)}`
            ),
        /** Better Auth's own route: the role its owner and admins may write. */
        updateMemberRole: (organizationId: string, memberId: string, role: OrgRole) =>
            post<MemberRow>('/api/auth/organization/update-member-role', {
                organizationId,
                memberId,
                role
            }),
        /** Better Auth's own route: a member or their email, for its owners and admins. */
        removeMember: (organizationId: string, memberIdOrEmail: string) =>
            post<MemberRemoved>('/api/auth/organization/remove-member', {
                organizationId,
                memberIdOrEmail
            }),
        /** Better Auth's own route: the signed-in person leaves an organization. */
        leaveOrganization: (organizationId: string) =>
            post<MemberLeft>('/api/auth/organization/leave', { organizationId }),
        /** Open invitations of the organization, newest first; for its owners and admins. */
        invitations: () => call<{ items: InvitationView[] }>(`${API_BASE_PATH}/org/invitations`),
        /** The link is in this answer only: Grant keeps no copy of it. */
        invite: (invitation: NewInvitation) =>
            post<{ invitation: InvitationView; link: string }>(
                `${API_BASE_PATH}/org/invitations`,
                invitation
            ),
        withdrawInvitation: (id: string) =>
            call<void>(`${API_BASE_PATH}/org/invitations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
        /** A page of the audit log, newest first; `nextCursor` asks for the older page. */
        audit: (filter: AuditFilter, cursor?: string | null) => {
            const query = new URLSearchParams({ limit: '50' })

            if (filter.project) {
                query.set('project', filter.project)
            }

            if (filter.actor) {
                query.set('actor', filter.actor)
            }

            if (filter.action) {
                query.set('action', filter.action)
            }

            if (filter.from) {
                query.set('from', filter.from)
            }

            if (filter.to) {
                query.set('to', filter.to)
            }

            if (cursor) {
                query.set('cursor', cursor)
            }

            return call<AuditPage>(`${API_BASE_PATH}/audit?${query}`)
        },
        /** A page of the project's tokens, newest first; `nextCursor` asks for the next. */
        tokens: (project: string, cursor?: string) =>
            call<{ items: ApiTokenView[]; nextCursor: string | null }>(
                `${API_BASE_PATH}/tokens?project=${encodeURIComponent(project)}${
                    cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
                }`
            ),
        openLink: (token: string) => call<LinkView>(`${API_BASE_PATH}/links/${encodeURIComponent(token)}`),
        releaseActions: (releaseId: string) =>
            call<ReleaseActions>(`${API_BASE_PATH}/releases/${encodeURIComponent(releaseId)}/actions`),
        runFilters: (project: string) =>
            call<RunFilters>(`${API_BASE_PATH}/projects/${encodeURIComponent(project)}/runs/filters`),
        /** A page of a project's runs, newest first; `nextCursor` asks for older ones. */
        projectRuns: (project: string, filter: RunFilter, cursor?: string | null) => {
            const query = new URLSearchParams({ projectId: project, ...filter })

            if (cursor) {
                query.set('cursor', cursor)
            }

            return call<{ items: RunRow[]; nextCursor: string | null }>(`${API_BASE_PATH}/runs?${query}`)
        },
        decideRun: (runId: string, { kind, ...body }: RunPress) =>
            post<{ run: RunSummary }>(`${API_BASE_PATH}/runs/${encodeURIComponent(runId)}/${kind}`, body),
        /** The record from its start: the events after one, 200 at a time. */
        runEvents: (runId: string, after: number) =>
            call<{ events: RunEvent[]; newerEvents: boolean }>(
                `${API_BASE_PATH}/runs/${encodeURIComponent(runId)}/events?after=${after}&limit=200`
            ),
        run: (project: string, number: string) =>
            call<RunAnswer>(
                `${API_BASE_PATH}/projects/${encodeURIComponent(project)}/runs/${encodeURIComponent(number)}`
            ),
        /** A release's newest runs; a `nextCursor` says there are older ones. */
        releaseRuns: (projectId: string, releaseId: string) => {
            const query = new URLSearchParams({ projectId, releaseId })

            return call<{ items: ListedRun[]; nextCursor: string | null }>(`${API_BASE_PATH}/runs?${query}`)
        },
        /**
         * `key` stays the same for every try of one request, so that it starts one run. Without `confirm`,
         * no `X-Grant-Confirm` is sent.
         */
        startRun: (request: RunRequest, key: string, confirm: string | undefined) =>
            post<{ run: RunSummary }>(`${API_BASE_PATH}/runs`, request, {
                'idempotency-key': key,
                ...(confirm !== undefined && { 'x-grant-confirm': confirm })
            }),
        /** The organization the dashboard works in (09 D-09.7). */
        setActiveOrganization: (organizationId: string) =>
            post<{ activeOrganizationId: string }>(`${API_BASE_PATH}/me/active-org`, { organizationId }),
        /** The token itself is in this answer only. */
        createToken: (token: NewToken) =>
            post<{ token: string; apiToken: ApiTokenView }>(`${API_BASE_PATH}/tokens`, token),
        revokeToken: (id: string) =>
            call<void>(`${API_BASE_PATH}/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' }),
        passkeys: () =>
            call<Array<{ id: string; name?: string | null; createdAt: string }>>(
                '/api/auth/passkey/list-user-passkeys'
            ),
        deletePasskey: (id: string) => post<unknown>('/api/auth/passkey/delete-passkey', { id }),
        passkeyRegisterOptions: () => call<unknown>('/api/auth/passkey/generate-register-options'),
        passkeyRegister: (response: unknown, name: string) =>
            post<unknown>('/api/auth/passkey/verify-registration', { response, name }),
        passkeySignInOptions: () => call<unknown>('/api/auth/passkey/generate-authenticate-options'),
        passkeySignIn: (response: unknown) =>
            post<unknown>('/api/auth/passkey/verify-authentication', { response })
    }
}

export type Api = ReturnType<typeof createApi>

export const api = createApi()

/**
 * The API for a page that acts for one organization, or for one person. The session, and the organization it
 * works in, is shared by every tab; the server refuses these requests once it works in another organization
 * (`auth.organization_changed`), so the page never reads or writes another organization's project of the
 * same slug, and once someone else is signed in (`auth.session_changed`), so nothing a page shows one person
 * is done as another. What changes something for whoever is signed in is sent with the viewer. The plain
 * `api` reads, signs people in, and accepts an invitation, which the server holds to the invited address.
 */
export const apiFor = (organizationId: string | undefined, viewer?: string) =>
    createApi((input, init = {}) =>
        fetch(input, {
            ...init,
            headers: { ...(init.headers as Record<string, string>), ...pinned(organizationId, viewer) }
        })
    )

/** The headers that say which organization a request is for, and for whom. */
export const pinned = (organizationId: string | undefined, viewer?: string): Record<string, string> => ({
    ...(organizationId !== undefined && { 'x-grant-organization': organizationId }),
    ...(viewer !== undefined && { 'x-grant-viewer': viewer })
})
