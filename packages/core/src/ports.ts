// SPDX-License-Identifier: Apache-2.0
// Port interfaces. Adapters live in apps/* and packages/db; core never imports them (09 §5.2).

import type {
    Action,
    Environment,
    ExecutorKind,
    Permission,
    ReleaseEventType,
    ReleaseSourceKind,
    ReleaseStatus,
    RerunPolicy,
    ResultMode,
    RunEventType,
    RunStatus
} from '@grantgate/config-model'
import type { Joined, Words } from '@grantgate/words'
import type { DeploymentRun } from './deployments.ts'
import type { ReleaseAuthor } from './release-authors.ts'
import type { KeptChange } from './release-changes.ts'
import type { FieldValue } from './release-type.ts'
import type { ReleaseVersion } from './release-version.ts'

export interface Clock {
    now(): Date
}

/**
 * The time of the database that holds the runs, sampled on each call. Run deadlines are stored and judged
 * by it, so that an app server whose clock differs cannot make a run token live too short or too long.
 */
export interface StoreClock {
    now(): Promise<Date>
}

export interface IdGenerator {
    /** UUIDv7, so ids sort by creation time (D-21). */
    next(): string
}

// ── What changed ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Something that was committed, named by ids alone: a hint for a page to read again (09 §10). It never holds
 * what changed, which is read through the API with its own permission checks.
 */
export type Change =
    | { kind: 'run'; runId: string }
    | { kind: 'release'; orgId: string; releaseId: string }
    /** A revision was published. */
    | { kind: 'config'; revisionId: string }
    /** A draft, or a revision waiting for approval, was opened, saved, sent, sent back or discarded. */
    | { kind: 'draft'; revisionId: string }
    /** What a person may see may have changed: their streams are judged again. Never sent to a browser. */
    | { kind: 'access'; orgId: string; userId: string }
    /** Changes may have gone untold: whoever listens reads again what it shows. */
    | { kind: 'reset' }

export interface ChangeFeed {
    /** Says that a change is committed. Never throws, and is not waited for. */
    tell(change: Change): void
    /**
     * Hears every change told to this feed, by whichever process tells it. `state` is told when that stops
     * being so and when it is so again. Answers how to stop hearing.
     */
    listen(heard: (change: Change) => void, state?: (hearing: boolean) => void): () => void
    /** False while what is told elsewhere may not arrive here. */
    hearing(): boolean
}

// ── Runs ──────────────────────────────────────────────────────────────────────────────────────────────

/** Where a run lives at its provider (run.external_ref). */
export interface ExternalRunRef {
    id: string
    url?: string
    data?: Record<string, string | number>
}

export interface RunLink {
    label: string
    url: string
}

/** run.result (.plan/10 §9.1). */
export interface RunResult {
    conclusion?: string
    providerStatus?: string
    note?: string
    links?: RunLink[]
    error?: {
        code: string
        message: string
        hint?: string
        providerStatus?: number
        /** A time the message names, written as it is there, so that a card can say it in its own zone. */
        instant?: string
        /** Of a sentence of Grant's own: its id, so that a page can say it in another language. */
        words?: Words | Joined
    }
}

/** Columns a transition may set along with the status. Undefined leaves a column as it is. */
export interface RunPatch {
    externalRef?: ExternalRunRef | null
    executorState?: Record<string, unknown> | null
    dispatchUncertain?: boolean
    callbackTokenHash?: string | null
    callbackTokenExpiresAt?: Date | null
    result?: RunResult | null
    startedAt?: Date | null
    finishedAt?: Date | null
    /** A database time: compare it with the database's clock ({@link StoreClock}), not the app server's. */
    timeoutAt?: Date | null
    /** A database time, as `timeoutAt`. */
    nextReconcileAt?: Date | null
}

export interface NewRunEvent {
    type: RunEventType
    fromStatus?: RunStatus | null
    toStatus?: RunStatus | null
    /** Redacted; never a secret or a token. */
    payload?: Record<string, unknown>
    /** `user:<id>`, `system`, `connection:<id>` or `run_token`. */
    actor: string
}

/** [from, until) in epoch milliseconds, compared with the database's clock ({@link StoreClock}). */
export interface TimeWindow {
    from: number
    until: number
}

/**
 * What a queued run was judged from before it is sent (09 §8.4). A write bound to it loses once any of it no
 * longer holds: the project was published or archived, the release or the executor's connection was written
 * to, the connection was turned off, or the rerun rule now refuses the run.
 */
export interface DispatchEvidence {
    orgId: string
    projectId: string
    releaseId: string
    releaseRevision: number
    releaseRowVersion: number
    actionId: string
    environmentId: string | null
    /** The revision whose policy was judged: it must still be the published one. */
    publishedRevisionId: string
    /** The action's rerun policy, which the store judges again. */
    rerun: RerunPolicy
    /** The executor's connection as it was read, or null when the executor has none. */
    connection: { id: string; rowVersion: number } | null
    /**
     * The release's runs that counted when it was judged, this one left out, where a condition reads them
     * (`readsDeployments`): the same ones must count and stand as they did.
     */
    deploymentRuns?: readonly Pick<DeploymentRun, 'number' | 'status'>[] | undefined
}

export interface RunTransition {
    id: string
    from: readonly RunStatus[]
    to: RunStatus
    now: Date
    /** Also require this version: the update loses if anyone wrote the run since it was read. */
    expectedVersion?: number
    /** Also require the database's clock to be inside this window at the write. */
    timeWindow?: TimeWindow
    /** Also require what the run was judged from to still hold at the write. */
    evidence?: DispatchEvidence
    patch?: RunPatch
    /** Written in the same atomic group, and only when this transition wins. */
    events?: readonly NewRunEvent[]
    /** A page shows the run otherwise after this write, though its status stands and no event is written. */
    shown?: boolean
}

export interface RunDetail {
    id: string
    orgId: string
    number: number
    status: RunStatus
    actorId: string
    version: number
    externalRef: ExternalRunRef | null
    executorState: Record<string, unknown> | null
    dispatchUncertain: boolean
    callbackTokenHash: string | null
    callbackTokenExpiresAt: Date | null
    result: RunResult | null
    startedAt: Date | null
    finishedAt: Date | null
    timeoutAt: Date | null
    nextReconcileAt: Date | null
    updatedAt: Date
}

/** The part of the run store that the run engine uses (packages/db implements it). */
export interface RunRepository {
    getRunDetail(id: string): Promise<RunDetail | undefined>
    /** Conditional status change: true only for the caller whose update won. */
    transition(transition: RunTransition): Promise<boolean>
    /** False when the run does not exist. */
    appendRunEvent(runId: string, event: NewRunEvent, now: Date): Promise<boolean>
}

/**
 * Of the runs that succeeded in an environment of a project, the one that ended last, of any release and any
 * action. It is only that: nothing says which action deploys, so it is not what is deployed there.
 */
export interface LastSucceededRun {
    environmentId: string
    /** `releaseRevision` is the build of its release it was of; null for a run that kept none. */
    run: { id: string; number: number; finishedAt: Date; releaseRevision: number | null }
    /** `tag` and `version` are null where Grant does not have the release. */
    release: { id: string; tag: string | null; version: string | null }
}

/** What a project's runs have come to, for pages that show it (packages/db implements it). */
export interface RunHistoryRepository {
    /**
     * Of each of these environments that has one, in no order. Of two that ended in the same instant, the one
     * with the higher number.
     */
    findLastSucceeded(
        scope: OrgScope,
        projectId: string,
        environmentIds: readonly string[]
    ): Promise<LastSucceededRun[]>
}

/** Run tokens (.plan/12 §9). auth implements it; core never sees how they are made. */
export interface RunTokens {
    /** A new token and the hash to store. */
    issue(): Promise<{ token: string; hash: string }>
    /**
     * Whether a token has the shape of one that is issued, its checksum included. What has not is refused
     * without reading anything; the shape is no secret.
     */
    isWellFormed?(token: string): boolean
    /** Constant-time check of a presented token against a stored hash. */
    verify(token: string, hash: string): Promise<boolean>
    /** Pure credential comparison key, equal only for equivalent hashes; null for an unusable hash. */
    normalizeHash?(hash: string): string | null
}

// ── Jobs ──────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Every type of job Grant queues. The server has a handler for each, which a test holds it to: a job of a
 * type without one would stay in the queue for ever.
 */
export const JOB_TYPES = [
    'notify.card',
    'notify.run_card',
    'connection.health',
    'run.dispatch',
    'run.reconcile'
] as const
export type JobType = (typeof JOB_TYPES)[number]

/** A job written in the same atomic group as the change that needs it (.plan/10 §11.1). */
export interface NewJob {
    id: string
    orgId: string | null
    type: JobType
    payload: unknown
    priority?: number
    runAt: Date
    dedupeKey?: string | null
    maxAttempts?: number
    /**
     * What to do when an open job already has this dedupe key. `fail` (the default) aborts the whole
     * atomic group, so a dispatch can never vanish silently; `skip` is for jobs where one pending copy is
     * enough, such as refreshing a card. `once` skips a job whose id is there already, open or finished: for
     * a job queued by another that may run again, under an id made from that one.
     */
    onDuplicate?: 'fail' | 'skip' | 'once'
}

// ── Releases ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * The organization a repository call acts in (.plan/10 §17): every query filters on it, so an id from
 * another organization is not found. The run and config repositories take it in Phase 1.
 */
export interface OrgScope {
    readonly orgId: string
}

/** A release row (.plan/10 §8.1). */
export interface ReleaseRecord {
    id: string
    orgId: string
    projectId: string
    releaseTypeId: string
    tag: string
    version: ReleaseVersion
    versionSort: string
    commitSha: string | null
    ref: string | null
    url: string | null
    status: ReleaseStatus
    source: ReleaseSourceKind
    fields: Record<string, FieldValue>
    /** Who wrote it, the most commits first; empty when no announce said. */
    authors: ReleaseAuthor[]
    /** What is in it, newest first, as `keptChanges` keeps it; empty when no announce said. */
    changes: KeptChange[]
    /** How many changes it has, which may be more than are kept. */
    changesCount: number
    /** The CI run that built it, an https URL. */
    buildUrl: string | null
    revision: number
    configRevisionId: string
    /** `token:<id>`, `user:<id>` or `connection:<id>`. */
    announcedBy: string
    /**
     * What supersedes it; kept when a superseded release fails, so a later ready announce knows it lost
     * its place once (`ReleaseWrite.resupersede`).
     */
    supersededBy: string | null
    enrichedAt: Date | null
    readyAt: Date | null
    createdAt: Date
    updatedAt: Date
    /** Goes up on every write to the row: an update that read an older one loses (re-announce races). */
    rowVersion: number
    /**
     * A superseded release was rebuilt and the new build has not finished: a restore makes it `building`,
     * not `ready`. Its `readyAt` stays when it was ready before it was superseded (03 D-03.24).
     */
    buildPending: boolean
    /**
     * The CI run attempt of the build's latest result (`TagSource.attempt`), when the source gave one: a
     * result of an earlier attempt of the same commit is late (03 D-03.32).
     */
    buildAttempt: number | null
}

/** A release as a list of them reads it: without what is in it, so no rule is judged on an empty list. */
export type ReleaseSummary = Omit<ReleaseRecord, 'changes'>

/** What a new release need not say: it then has none. */
type Optional = 'buildAttempt' | 'authors' | 'changes' | 'changesCount' | 'buildUrl'

export type NewRelease = Omit<
    ReleaseRecord,
    'supersededBy' | 'enrichedAt' | 'updatedAt' | 'rowVersion' | 'buildPending' | Optional
> &
    Partial<Pick<ReleaseRecord, Optional>>

export interface NewReleaseEvent {
    type: ReleaseEventType
    payload?: Record<string, unknown>
    actor: string
}

/** The side effects of a release write; written only when the write itself wins. */
export interface ReleaseWrite {
    events: readonly NewReleaseEvent[]
    jobs: readonly NewJob[]
    /**
     * The written release is `ready`: older `ready` releases of its type that no run ever deployed
     * become `superseded` by it (03 §7.7, `lifecycle.supersede`), each with a `superseded` event and a
     * card job (`RELEASE_CARD_JOB`).
     */
    supersede?: boolean
    /**
     * The written release left `ready` (failed, or back to building): the releases it superseded are
     * ready again (building, if their own rebuild has not finished), each with a `restored` event and a
     * card job, unless a newer ready release of their type now supersedes them instead. A release put back
     * to building hands back what it superseded in turn, the same way, down the chain (03 D-03.32).
     */
    restore?: boolean
    /**
     * The written release becomes ready but was superseded before (its `supersededBy` is kept through a
     * failure): if a newer ready release of its type is there and no run deployed it, it is superseded
     * again by the lowest such, with a `superseded` event; otherwise `supersededBy` is cleared. Runs before
     * `supersede`, which then only acts if the release is still ready.
     */
    resupersede?: boolean
    /** With `restore`: may hand a restored release to a newer ready one (false when the type does not supersede). */
    restoreRepoints?: boolean
    /**
     * Required with `supersede` or `restore`: an id from the IdGenerator. The card job for each release
     * superseded or restored gets this id with its last 12 hex digits replaced by the id of the
     * `release_event` the write gave that release, so the ids come from the port, never repeat, and replay
     * the same in tests.
     */
    cardSeed?: string
}

/** Columns an update sets; undefined leaves a column as it is. */
export interface ReleaseChanges {
    status?: ReleaseStatus
    source?: ReleaseSourceKind
    version?: ReleaseVersion
    versionSort?: string
    commitSha?: string | null
    ref?: string | null
    url?: string | null
    fields?: Record<string, FieldValue>
    authors?: ReleaseAuthor[]
    /** The whole list, with `changesCount`. */
    changes?: KeptChange[]
    changesCount?: number
    buildUrl?: string | null
    revision?: number
    configRevisionId?: string
    announcedBy?: string
    enrichedAt?: null
    readyAt?: Date | null
    /** A superseded release that becomes something else is no longer superseded by anything. */
    supersededBy?: null
    buildPending?: boolean
    buildAttempt?: number | null
}

export interface ReleaseUpdate {
    id: string
    /** The update loses unless the row is still as it was read: no other write since. */
    expected: { rowVersion: number }
    set: ReleaseChanges
    /**
     * Runs of this release that have not started (`UNSTARTED_RUN_STATUSES`) become `expired`, with this
     * reason on their events: they were for a build that changed or failed (.plan/10 §14).
     */
    expireOpenRuns?: 'release_changed' | 'release_failed'
    now: Date
}

export type CreateReleaseResult =
    | { created: true; release: ReleaseRecord }
    /** Another announce of the same project, type and tag won: decide again against it. */
    | { created: false; existing: ReleaseRecord }

/** The part of the release store that release ingest uses (packages/db implements it). */
export interface ReleaseRepository {
    findRelease(
        scope: OrgScope,
        projectId: string,
        releaseTypeId: string,
        tag: string
    ): Promise<ReleaseRecord | undefined>
    /** In the release's own organization. */
    createRelease(release: NewRelease, write: ReleaseWrite): Promise<CreateReleaseResult>
    /**
     * The updated release, or undefined when it changed since it was read (or is not in the scope). `expired`:
     * the runs not yet started that the write ended.
     */
    updateRelease(
        scope: OrgScope,
        update: ReleaseUpdate,
        write: ReleaseWrite
    ): Promise<(ReleaseRecord & { expired?: string[] }) | undefined>
}

// ── Setup ─────────────────────────────────────────────────────────────────────────────────────────────

/** One `instance_setting` row `setup_token:<hash>` per token a server start issued (12 §3.1, D-12.24). */
export interface SetupTokenRecord {
    hash: string
    createdAt: Date
    expiresAt: Date
}

/** While setup is pending: the stored tokens, newest first; some may have expired since they were stored. */
export type SetupState = { completed: true } | { completed: false; tokens: SetupTokenRecord[] }

/** Tokens kept at once: one per replica start within 24 hours, more than enough for a rolling update. */
export const MAX_SETUP_TOKENS = 10

/** What finishing setup writes, all or nothing (10 §5.1, D-12.24). */
export interface CompleteSetupWrite {
    /** Only a token with this hash that has not expired at `now` can be used, and only once: finishing setup
     * removes every token. */
    tokenHash: string
    now: Date
    /** The signed-in user who becomes instance admin and owner of the first organization. */
    userId: string
    organization: { id: string; name: string; slug: string }
    memberId: string
}

export type CompleteSetupResult = 'completed' | 'invalid_token' | 'slug_taken'

/** The instance's setup state (packages/db implements it). */
export interface SetupRepository {
    getSetupState(): Promise<SetupState>
    /**
     * Adds a token beside those of other replicas, unless setup has completed: then false, and nothing is
     * written. Expired tokens are dropped, and the oldest beyond `MAX_SETUP_TOKENS`.
     */
    saveSetupToken(token: SetupTokenRecord): Promise<boolean>
    /**
     * Only if a token with this hash has not expired: creates the organization, its owner, the instance
     * admin flag and `setup_completed`, and deletes every token. Two calls with valid tokens: one wins.
     * `slug_taken` only when the token was valid and the URL name was the reason.
     */
    completeSetup(write: CompleteSetupWrite): Promise<CompleteSetupResult>
}

/** `grant_setup_` tokens (packages/auth implements it). */
export interface SetupTokens {
    /** A new token and the hash to store. */
    issue(): Promise<{ token: string; hash: string }>
    /** The shape and checksum are right. */
    isWellFormed(token: string): boolean
    hash(token: string): Promise<string>
    /** Constant-time check of a presented token against a stored hash. */
    verify(token: string, hash: string): Promise<boolean>
}

// ── API tokens ────────────────────────────────────────────────────────────────────────────────────────

/** `ci` belongs to a project (its CI), `pat` to a person (12 §7.1). */
export type ApiTokenKind = 'ci' | 'pat'

/** `api_token` (.plan/10 §6.5), without its hash. */
export interface ApiTokenRecord {
    id: string
    orgId: string
    kind: ApiTokenKind
    /** The project a `ci` token acts for. */
    projectId: string | null
    /** The person a `pat` token acts for. */
    userId: string | null
    name: string
    /** `grant_ci_7Hq2`: the kind's prefix and four characters, for people to tell tokens apart. */
    prefix: string
    last4: string
    scopes: Permission[]
    source: 'manual' | 'oidc_exchange'
    expiresAt: Date
    lastUsedAt: Date | null
    lastUsedIp: string | null
    revokedAt: Date | null
    /** The user who created it. Kept as an id: nothing clears it when the user is deleted. */
    createdBy: string | null
    createdAt: Date
}

export type NewApiToken = Omit<ApiTokenRecord, 'lastUsedAt' | 'lastUsedIp' | 'revokedAt'> & {
    /** Lowercase hex SHA-256 of the whole token. */
    hash: string
}

/** API tokens (packages/db implements it). */
export interface ApiTokenRepository {
    createApiToken(token: NewApiToken): Promise<void>
    /** Unscoped: a presented token says which organization it belongs to. Revoked and expired ones too. */
    findApiTokenByHash(hash: string): Promise<ApiTokenRecord | undefined>
    /**
     * Newest first, at most `limit`, after `after` (the last one of the previous page). Only tokens still
     * live at `since`: revoked or expired before it, they are left out.
     */
    listApiTokens(scope: OrgScope, query: ApiTokenQuery): Promise<ApiTokenRecord[]>
    /**
     * Revokes a live token and returns it as revoked (with its project), or undefined when there is no such
     * token in the scope or it was revoked already.
     */
    revokeApiToken(scope: OrgScope, id: string, now: Date): Promise<ApiTokenRecord | undefined>
    /** Records a use, unless one was recorded after `since` (writes at most once a minute per token). */
    touchApiToken(id: string, use: { at: Date; ip: string | null; since: Date }): Promise<void>
}

export interface ApiTokenQuery {
    projectId?: string
    since: Date
    limit: number
    after?: { createdAt: Date; id: string }
}

/** `grant_ci_` and `grant_pat_` tokens (packages/auth implements it). */
export interface ApiTokens {
    issue(kind: ApiTokenKind): Promise<{ token: string; hash: string; prefix: string; last4: string }>
    /** The kind a token has the shape and checksum of, or null. Says nothing about whether it is valid. */
    kindOf(token: string): ApiTokenKind | null
    hash(token: string): Promise<string>
}

/** One action's executor, as its connector is asked about it. */
export interface ExecutorInput {
    config: unknown
    mappingKeys: readonly string[]
    /** Absent when the document's mode is not one the kind supports, which is already reported. */
    resultMode?: ResultMode
}

export interface ExecutorFinding {
    /** `executor.<kind>.*`: it becomes the issue's code. */
    code: string
    severity: 'error' | 'warning'
    message: string
    /** Which sentence the message is, or which sentences, where Grant has ids for them. */
    words?: Words | Joined
    /** From the action's executor, such as `config.ref`; or `mapping`, for the action's mapping. */
    path?: string
}

/** Each connector's pure check of one action, by executor kind. It needs no connection. */
export type ExecutorChecks = ReadonlyMap<ExecutorKind, (input: ExecutorInput) => readonly ExecutorFinding[]>

/** What the members of a project may do now, by the rules a run is admitted and approved by. */
export interface ConfigMembers {
    /** Whether any member may run the action. */
    canRun(action: Action): boolean
    /**
     * How many members could approve a run of the action there, leaving out who asked for it where they
     * may not approve their own: the most there are for any member who may run it.
     */
    approvers(action: Action, environment: Environment | null): number
    /** Whether whoever asks for a run there is kept from approving it. */
    preventsSelfApproval(action: Action, environment: Environment | null): boolean
}
