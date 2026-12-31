// SPDX-License-Identifier: Apache-2.0
// Run, release and job repositories (.plan/10 §8, §9, §11, §12.2). One contract, one implementation per dialect; the
// contract tests run the same scenarios against SQLite, D1 and Postgres.

import type {
    ProjectRole,
    ReleaseEventType,
    ReleaseStatus,
    RerunPolicy,
    RunEventType,
    RunSource,
    RunStatus
} from '@grantgate/config-model'
import type {
    ApiTokenRepository,
    CallbackEventEvidence,
    CallbackEventOutcome,
    CallbackMismatch,
    CallbackStartEvidence,
    Clock,
    DeploymentRun,
    DispatchEvidence,
    NewJob,
    NewRelease,
    NewRunEvent,
    OrgScope,
    ReleaseRecord,
    ReleaseRepository,
    ReleaseSummary,
    ReleaseWrite,
    RunApprovalDecision,
    RunDetail,
    RunReleaseSnapshot,
    RunRepository,
    RunTransition,
    SetupRepository
} from '@grantgate/core'
import type { AuditStore } from './audit-store.ts'
import type { CardMessageStore } from './card-message-store.ts'
import { type ConfigStore, isUuid } from './config-store.ts'
import type { ConnectionStore } from './connection-store.ts'
import type { LegacyShimStore } from './legacy-shim-store.ts'
import type { MemberWrites } from './member-writes.ts'
import type { ProjectRoleStore } from './project-role-store.ts'
import type { ProjectSecretStore } from './project-secret-store.ts'
import type { RunWriteSession } from './run-approval-session.ts'
import type { EvaluatedCallbackResult } from './run-callback-result.ts'
import type { RunCardScanStore } from './run-card-store.ts'
import type { RunReadStore } from './run-reads.ts'
import type { EvaluatedReplayExpiry } from './run-replay-expiry.ts'

export type { RunSource }

export interface NewRun {
    id: string
    orgId: string
    projectId: string
    actionId: string
    releaseId: string
    environmentId: string | null
    /** From runLocks() in core. */
    lockKey: string | null
    envKey: string | null
    envExclusive: boolean
    status: 'created' | 'queued' | 'awaiting_approval'
    actorId: string
    source: RunSource
    idempotencyKey?: string | null
    admission?: RunAdmission
    now: Date
}

/** The organization membership and live user bindings used by the caller to authorize a write. */
export interface ProjectAccessSnapshot {
    userId: string
    orgRole: string
    /** Exact verified email used to evaluate the guards, or null when the account has none. */
    verifiedEmail: string | null
    roles: readonly ProjectRole[]
}

/** Immutable admission data. The write also checks the versions it was evaluated against. */
export interface RunAdmission {
    configRevisionId: string
    /** Verified stored hash to compare at the write boundary, when provided by the caller. */
    configDocumentHash?: string
    releaseRevision: number
    releaseRowVersion: number
    /** What the run keeps of that release for its cards, which a later build overwrites on the release. */
    releaseSnapshot?: RunReleaseSnapshot | null
    /**
     * The release's runs that counted when it was judged, where a condition reads them
     * (`readsDeployments`): the write is refused unless the same ones count and stand as they did.
     */
    deploymentRuns?: readonly Pick<DeploymentRun, 'number' | 'status'>[] | undefined
    /** Project bindings read by the caller to evaluate permissions and the action's guards. */
    projectAccess: ProjectAccessSnapshot
    /**
     * Internal web session evidence, with the auth deadline including step-up if required. The write is
     * refused unless the database's clock finds that session live, inside that bound and working in the
     * organization.
     */
    session?: RunWriteSession
    /**
     * Read again at a write without session evidence, so a binding that expires after evaluation grants
     * nothing. With that evidence the database's clock does it.
     */
    clock: Clock
    inputs: Record<string, string | number | boolean | string[] | null>
    reason: string | null
    approvalsRequired: number
    expiresAt: Date | null
    queuedAt: Date | null
    dispatchAt: Date | null
    requestHash: string
    rerun: RerunPolicy
    /**
     * Epoch milliseconds, from inclusive to exclusive, in which the database's own clock must fall for
     * what was evaluated to still hold.
     *
     * The write also expires the overdue approvals in its way. With session evidence or a window it judges
     * their deadline by the database's clock, and only while what it was given holds; with neither, by
     * `clock`. PostgreSQL rolls that expiry back when a session write then finds the session, access or
     * window ended. SQLite and D1 read the clock once for the expiry and again for the insert, so a bound
     * that passes between the two leaves the overdue approval expired and the run refused.
     */
    timeWindow?: { from: number; until: number }
}

export type RunAdmissionSnapshot = Omit<
    RunAdmission,
    | 'configDocumentHash'
    | 'releaseRowVersion'
    | 'projectAccess'
    | 'session'
    | 'clock'
    | 'timeWindow'
    | 'requestHash'
    | 'rerun'
> &
    Pick<NewRun, 'projectId' | 'releaseId' | 'actionId' | 'environmentId'>

/** Said by a store asked to admit a run with a time window its clock cannot be compared with. */
export const TIME_WINDOW_ERROR =
    'Run admission time window must be integer epoch milliseconds, from before until' as const

/** An admission's time window is one a database clock can be compared with, or there is none. */
export function isTimeWindow(window: RunAdmission['timeWindow']): boolean {
    return (
        window === undefined ||
        (window !== null &&
            Number.isSafeInteger(window.from) &&
            Number.isSafeInteger(window.until) &&
            window.from < window.until)
    )
}

/** Validate decoded input maps so neither dialect exposes malformed stored inputs to a worker. */
export function isAdmissionInputMap(value: unknown): value is RunAdmissionSnapshot['inputs'] {
    return (
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        Object.values(value).every(
            (input) =>
                input === null ||
                typeof input === 'string' ||
                typeof input === 'boolean' ||
                (typeof input === 'number' && Number.isFinite(input)) ||
                (Array.isArray(input) && input.every((item) => typeof item === 'string'))
        )
    )
}

export interface RunRow {
    id: string
    number: number
    status: RunStatus
    lockKey: string | null
    actorId: string
    version: number
}

export interface JobRow {
    id: string
    orgId: string | null
    type: string
    status: string
    attempts: number
    maxAttempts: number
    payload: unknown
    dedupeKey: string | null
    runAt: Date
    /** When it was queued; `runAt` moves on with each retry or deferral. */
    createdAt: Date
    lastError: JobFailure | null
}

/**
 * One claim of a job: the worker and the attempt it was claimed for. A worker whose lock lapsed, and whose
 * job was claimed again, holds an older attempt, so it cannot finish the newer claim.
 */
export interface JobClaim {
    id: string
    worker: string
    attempts: number
}

/** Why a job attempt failed, as kept in `last_error` (.plan/10 §11.1). Never a secret value. */
export interface JobFailure {
    code: string
    message: string
    retryable: boolean
}

export type CreateRunResult = (
    | { created: true; run: RunRow }
    /** Someone holds the lock or the environment: the caller answers "Started by <holder.actorId>". */
    | { created: false; reason: 'locked'; holder: RunRow }
    /** The action's rerun rule refuses another run of this build: `blocker` is the run it refuses for. */
    | { created: false; reason: 'rerun'; blocker: RunRow }
    /** The same run id or idempotency key was used before: the caller returns the earlier run. */
    | { created: false; reason: 'duplicate'; existing: RunRow; requestHash?: string | null }
    /** A run ID or request key collided with a row this guarded caller cannot read. */
    | { created: false; reason: 'key_conflict' }
    /** A lock held outside the scope in which this guarded caller may see its holder. */
    | { created: false; reason: 'lock_conflict' }
    /**
     * Stale, or the caller lost access, or the database clock left the admission's time window, or a run of
     * the release counts otherwise than when it was judged.
     */
    | {
          created: false
          reason:
              | 'stale'
              | 'deployments_changed'
              | 'access_changed'
              | 'outside_window'
              | 'revision_busy'
              | 'access_busy'
              | 'session_changed'
      }
) & {
    /** Overdue approvals in the way that the write expired, though it may have refused the run. */
    expired?: string[]
}

/**
 * A conditional status change, optionally bounded by the database's clock and by what the run was judged from.
 *
 * `timeWindow`: SQLite/D1 check it at the UPDATE; PostgreSQL rechecks before commit. This bounds the clock
 * samples, not lock waits or commit visibility.
 *
 * `evidence`: checked in the same write. PostgreSQL waits up to 250 ms for the project's run lock, then holds
 * the rows the evidence names until the commit without waiting for a writer of one. So false may mean only
 * that the database was busy, on embedded SQLite (better-sqlite3) too. D1 errors carry no code, so a busy D1
 * throws like any other failure.
 *
 * Other write errors still propagate. Supply valid patch, event and job data even if the transition may be
 * refused: adapters can serialize it before evaluating the guard.
 */
export type Transition = RunTransition

/** A queued run the store is asked about before it is sent. */
export type DispatchStateQuery = Pick<
    DispatchEvidence,
    'projectId' | 'releaseId' | 'releaseRevision' | 'actionId' | 'environmentId' | 'rerun'
> & { runId: string }

/** What only a query can tell of a queued run. */
export interface DispatchState {
    /** The run's project is archived. */
    archived: boolean
    /** The rerun rule still allows the run, as it is judged for a waiting one that is about to be queued. */
    rerunAllowed: boolean
}

export const TRANSITION_TIME_WINDOW_ERROR =
    'Run transition time window must be integer epoch milliseconds, from before until' as const

export interface RunEventRow {
    id: number
    runId: string
    type: RunEventType
    fromStatus: RunStatus | null
    toStatus: RunStatus | null
    payload: Record<string, unknown>
    actor: string
    createdAt: Date
}

export type { NewJob, NewRunEvent, RunDetail }

/** Store-owned identity and run state read together, without widening the core repository port. */
export type StoredRunDetail = RunDetail & {
    projectId: string
    releaseId: string
    /** The revision the run was admitted with; null for a run that was never admitted. */
    configRevisionId: string | null
    createdAt: Date
    /** Null when the exact deadline cannot be represented in the guarded writer's storage format. */
    guardedCallbackDeadline: Date | null
}

/** A database clock sample, in epoch milliseconds, as a Date. */
export function databaseDate(millis: unknown): Date {
    const date = new Date(Number.isSafeInteger(millis) ? (millis as number) : NaN)
    if (Number.isNaN(date.getTime()))
        throw new Error('The database returned no usable time. Check the database server clock, then retry.')
    return date
}

/** Internal guarded callback writer on the supported database schema. */
export interface GuardedCallbackResultStore {
    getRunDetail(id: string): Promise<StoredRunDetail | undefined>
    /**
     * The database's time now, in whole milliseconds and sampled on each call: the clock the guarded writes
     * judge the token deadline and the events grace by. Give it to core as its StoreClock. Throws when the
     * database returns no usable time.
     */
    databaseTime(): Promise<Date>
    /**
     * Commit trusted callback evidence against the current run, project/release ownership and database clock.
     * False means no write won. PostgreSQL lock contention or cancellation, and SQLITE_BUSY on embedded
     * SQLite (better-sqlite3), throw CallbackResultBusyError. D1 errors carry no code, so D1 contention is
     * an unknown outcome like any other D1 failure. SQLite/D1 require canonical UTC run timestamps and no
     * custom triggers on run or run_event: an unsupported trigger throws an error that names the cause, and
     * so does a tentative write that reaches its deadline. Transport failures may leave the outcome
     * unknown: read the current run before retrying. The clock guard bounds the samples within the
     * transaction, not commit visibility. Use guardedCallbackDeadline and validated, redacted result
     * content. Does not authenticate the token or enqueue jobs.
     */
    commitCallbackResult(input: EvaluatedCallbackResult): Promise<boolean>
    /**
     * Move a queued run whose dispatch is uncertain to running, for a report that proved it started, checking
     * what {@link commitCallbackResult} checks. It sets `startedAt`, makes the run next due at its time limit,
     * drops what was kept of looking for it, keeps any links as `executorState.reportedLinks`, and writes
     * the `status_changed` event. False, and errors, as there.
     */
    commitCallbackStart(input: CallbackStartEvidence): Promise<boolean>
    /**
     * Add one `callback_event` in a single guarded write against the current run, project/release ownership
     * and database clock, which is also its `createdAt`. An unfinished run takes it, and a finished one until
     * EVENTS_GRACE_MS after the earlier of its finish time and the audit event of its current status.
     * `commitCallbackResult` records database times. `transition` stores what its caller passes: the grace
     * of a run it finished holds when that is `databaseTime`, as dispatch passes, and shifts with the
     * caller's skew otherwise.
     * With `afterCancel`, for a run cancelled while it might still have been working, only a cancelled run takes
     * it, however long ago it ended: as `late_update` when it carries the status `finish` reported.
     * With `reported`, the status a `finish` gave on a run it does not end, the payload of the `callback_event`
     * carries it. Where `afterCancel.status` is set too, that one is kept and `reported` is ignored.
     * `late` and `refused` write nothing. PostgreSQL lock contention or cancellation, and SQLITE_BUSY on
     * embedded SQLite (better-sqlite3), throw CallbackResultBusyError; after any other error the event may
     * or may not be stored. That includes D1 contention, as D1 errors carry no code. Use
     * guardedCallbackDeadline and validated, redacted content. Does not authenticate the token.
     */
    appendCallbackEvent(input: CallbackEventEvidence): Promise<CallbackEventOutcome>
    /**
     * Add the one `error` event with code `CALLBACK_MISMATCH` that a run gets. The one statement that writes
     * it judges the run of this organization: ended by its provider (`result.providerStatus`), with another
     * status than `reported`, and not told so before. True only when it wrote. Errors as
     * `appendCallbackEvent`. Takes no token: what was reported is the caller's to establish.
     */
    recordCallbackMismatch(input: CallbackMismatch): Promise<boolean>
}

/** A person of a run. `email` is one they have proved is theirs. */
export interface RunPerson {
    id: string
    /** Null when Grant no longer has the account. */
    name: string | null
    email: string | null
}

export interface RunPeople {
    source: RunSource
    /** Null when a person did not ask for the run, or Grant no longer has them. */
    requester: RunPerson | null
    /** Who gave a standard approval, by user id. */
    approvers: RunPerson[]
}

/** A queued or running run that the reconciler has something to do for (.plan/09 §9). */
export interface DueRun {
    runId: string
    orgId: string
    /**
     * `dispatch`: queued, not claimed, and without an open `run.dispatch` job, so it needs one again.
     * `reconcile`: an uncertain dispatch or a running run, due for a look or past its time limit, and without
     * an open `run.reconcile` job.
     */
    needs: 'dispatch' | 'reconcile'
    /** When its dispatch was to happen (the undo window), if that was recorded. */
    dispatchAt: Date | null
}

export interface DueRunQuery {
    /** A database time, as the run's `nextReconcileAt` and `timeoutAt` are. */
    now: Date
    /** Only runs with an id after this one: the last of the page before. */
    after?: string
    limit: number
}

/**
 * The dedupe key of a run's job: at most one of each is open at a time (.plan/09 §8.1). Both `listDueRuns`
 * queries spell it in SQL, which must match.
 */
export const runJobKey = (runId: string, job: 'dispatch' | 'reconcile') => `run:${runId}:${job}`

/** A run that is not being made, to ask what would hold it back. */
export type RunHoldQuery = Pick<
    NewRun,
    | 'orgId'
    | 'projectId'
    | 'releaseId'
    | 'actionId'
    | 'environmentId'
    | 'lockKey'
    | 'envKey'
    | 'envExclusive'
    | 'now'
> & { releaseRevision: number; rerun: RerunPolicy }

export type HeldBy = Pick<RunRow, 'id' | 'number' | 'status'>

export interface RunHolds {
    /** A run that holds the lock this one would take. */
    lock: HeldBy | null
    /** The run the rerun rule would refuse this one for. */
    rerun: HeldBy | null
}

/** What one of a release's actions would be started as. */
export type HoldTarget = Pick<
    RunHoldQuery,
    'actionId' | 'environmentId' | 'lockKey' | 'envKey' | 'envExclusive' | 'rerun'
>

export type ReleaseHoldQuery = Pick<
    RunHoldQuery,
    'orgId' | 'projectId' | 'releaseId' | 'releaseRevision' | 'now'
> & { targets: readonly HoldTarget[] }

export interface RunStore extends RunRepository {
    /**
     * What would hold such a run back at `query.now`, found as `createRun` finds it, writing nothing. For
     * showing only: the write judges again. An approval overdue by then holds nothing, as the write expires it
     * first.
     */
    findRunHolds(query: RunHoldQuery): Promise<RunHolds>
    /**
     * `findRunHolds` of each target of a release, in their order, in two reads however many there are. Where
     * several runs are in the way of one, that with the lowest number is named.
     */
    findReleaseHolds(query: ReleaseHoldQuery): Promise<RunHolds[]>
    /** Oldest ids first, so a caller that pages with `after` sees every due run however long any stays due. */
    listDueRuns(query: DueRunQuery): Promise<DueRun[]>
    /**
     * Inserts the run and its jobs atomically. The run number is assigned here. If the run is not
     * inserted by this call (lock held, duplicate id or idempotency key), no job is written.
     */
    createRun(run: NewRun, jobs?: readonly NewJob[]): Promise<CreateRunResult>
    /**
     * Expires up to `limit` overdue requests and records their events atomically, and answers which. Null
     * uses the database clock.
     */
    expireDueApprovals(now: Date | null, limit: number): Promise<string[]>
    /** Expire one overdue approval only while its project belongs to this organization.
     * This is not a replay authorization check. Null uses the database clock.
     */
    expireRunApproval(scope: OrgScope, id: string, now: Date | null): Promise<boolean>
    /**
     * Expire a due, matching replay with live session and project access. Session and roles use database time.
     * An explicit cutoff preserves the caller's approval clock; null uses database time for the deadline too.
     * Requires usable run timestamps (canonical UTC on SQLite/D1); incompatible imports are left to the sweep.
     * Returns false if no transition is eligible. Rolls back and throws if a tentative write cannot be confirmed.
     */
    expireRunApprovalForReplay(
        scope: OrgScope,
        evidence: EvaluatedReplayExpiry,
        cutoff?: Date | null
    ): Promise<boolean>
    /** The immutable admission data of a run whose project is still in this organization; older runs have no snapshot. */
    getRunAdmission(scope: OrgScope, id: string): Promise<RunAdmissionSnapshot | undefined>
    /**
     * A historical standard decision, scoped to the run and its current project owner. The org scope
     * must come from an authorized context and any exposure requires separate project/run authorization.
     * On SQLite/D1, pass the exact identifiers from the authorized stored rows; do not case-fold them.
     * Undefined does not authorize a new vote. A writer must verify live guards atomically.
     */
    getRunApprovalDecision(
        scope: OrgScope,
        runId: string,
        approverId: string
    ): Promise<RunApprovalDecision | undefined>
    /**
     * Historical actor IDs with a standard approval, scoped like `getRunApprovalDecision`.
     * Does not check eligibility, status or deadline and does not join any caller transaction.
     * A writer must read or recheck this history inside its own atomic decision boundary.
     */
    listRunStandardApprovers(scope: OrgScope, runId: string): Promise<string[]>
    /**
     * Who asked for a run, from where, and who gave it a standard approval: what its templates and its
     * executor name them by. It returns names and verified addresses, so the org scope alone is not enough:
     * the caller must authorize access to the project and run first. The requester and the approvers are read
     * one after another, not as one snapshot. Undefined: there is no such run. Judges nothing about them.
     */
    getRunPeople(scope: OrgScope, runId: string): Promise<RunPeople | undefined>
    /**
     * Look up a stored request by its actor-specific key. With a target, require the stored run,
     * release and current project owner to match. Optional access evidence is checked in the same
     * read snapshot. The caller must authenticate and authorize the supplied evidence.
     */
    findRunRequest(
        scope: OrgScope,
        key: string,
        target?: {
            projectId: string
            releaseId: string
            access?: ProjectAccessSnapshot & {
                at: Date
                session?: RunWriteSession
                roleExpiries?: Partial<Record<ProjectRole, Date | null>>
            }
        }
    ): Promise<
        | {
              run: RunRow
              requestHash: string | null
              /** Targeted reads only. Compare PostgreSQL epoch milliseconds or SQLite/D1 stored text to the cutoff. */
              approvalDueAt?: number | string | null
          }
        | undefined
    >
    /**
     * Conditional status change. True only for the caller whose update changed the row; only that
     * caller's patch, run events and jobs are written.
     */
    transition(transition: Transition, jobs?: readonly NewJob[]): Promise<boolean>
    /**
     * Read in one statement. Undefined when the organization has no project with this run of this target, or
     * a value cannot name one: nothing is then known of the run or of its project. A transition that carries
     * `evidence` checks both answers again as it writes.
     */
    getDispatchState(scope: OrgScope, query: DispatchStateQuery): Promise<DispatchState | undefined>
    /** Oldest first. */
    listRunEvents(runId: string): Promise<RunEventRow[]>
    /** Enqueue with dedupe: false when an open job with the same dedupe key exists. */
    enqueue(job: NewJob): Promise<boolean>
    /** Whether a job of the organization, waiting or running, has a dedupe key that starts with `prefix`. */
    hasOpenJob(scope: OrgScope, prefix: string): Promise<boolean>
    /**
     * Claims up to `limit` ready jobs for one worker. Concurrent workers never get the same job, and a
     * job that has used up max_attempts is marked `dead` instead of being claimed again. Those this call
     * marked go to `ended`, once: one whose last attempt never came back says so in `lastError`.
     */
    claimJobs(
        worker: string,
        limit: number,
        now: Date,
        types?: readonly string[],
        ended?: (dead: JobRow[]) => void
    ): Promise<JobRow[]>
    /** Marks the claimed job done. False when the claim is no longer this worker's. */
    completeJob(claim: JobClaim, now: Date): Promise<boolean>
    /**
     * Records why the claimed attempt failed. With `retryAt` and attempts left, the job waits until then;
     * otherwise it is `dead`. False when the claim is no longer this worker's.
     */
    failJob(claim: JobClaim, failure: JobFailure, retryAt: Date | null, now: Date): Promise<boolean>
    /**
     * Puts the claimed job back until `runAt` without counting the attempt: it waited on something else (a
     * card another job holds), not failed. False when the claim is no longer this worker's.
     */
    deferJob(claim: JobClaim, runAt: Date, now: Date): Promise<boolean>
    /**
     * Replaces the payload of a job while it runs that attempt: what it has to know when it runs again. False
     * when it is not running it.
     */
    amendJob(id: string, attempts: number, payload: unknown, now: Date): Promise<boolean>
    /** Deletes jobs finished before these times (.plan/10 §19): how many. */
    pruneJobs(before: { succeeded: Date; dead: Date }): Promise<number>
    getRun(id: string): Promise<RunRow | undefined>
    listJobs(): Promise<JobRow[]>
    close(): Promise<void>
}

export interface ReleaseEventRow {
    id: number
    releaseId: string
    type: ReleaseEventType
    payload: Record<string, unknown>
    actor: string
    createdAt: Date
}

/** The events that give a release the status or the revision it has: what its card has to tell. */
export const RELEASE_NEWS_EVENTS = [
    'announced',
    'reannounced',
    'failed',
    'restored'
] as const satisfies readonly ReleaseEventType[]

/** A deploy result that was reported for a release with no run to record it on (.plan/15 §7.4). */
export interface ExternalResult {
    /** Tells one report from another: a release keeps one event for each. */
    report: string
    status: 'succeeded' | 'failed' | 'cancelled'
    requestedBy?: string
    runUrl?: string
    title?: string
    note?: string
}

/**
 * Releases and their events (.plan/10 §8). Each write is one atomic group: the release row, then its events,
 * superseded releases, expired runs and jobs, which are written only when the row write itself won.
 */
export interface ReleaseStore extends ReleaseRepository {
    getRelease(scope: OrgScope, id: string): Promise<ReleaseRecord | undefined>
    /** As {@link getRelease} without the change list, for a read that has no use for up to 500 changes. */
    getReleaseSummary(scope: OrgScope, id: string): Promise<ReleaseSummary | undefined>
    /**
     * When the release came to have the status and revision it has: the latest event that gave it one, as a
     * write of anything else moves `updatedAt`, and `readyAt` stays from the first time.
     */
    getReleaseNewsAt(scope: OrgScope, id: string): Promise<Date | undefined>
    /** A project's releases, newest first (09 §13.4, 05 §5). */
    listReleases(scope: OrgScope, query: ReleaseListQuery): Promise<ReleaseSummary[]>
    /** The latest releases of the project of these types, newest first, each with its changes, in one read. */
    listLatestReleases(
        scope: OrgScope,
        query: { projectId: string; releaseTypeIds: readonly string[]; limit: number }
    ): Promise<ReleaseRecord[]>
    /** Oldest first; with `last`, only the latest that many, still oldest first. */
    listReleaseEvents(scope: OrgScope, releaseId: string, page?: { last: number }): Promise<ReleaseEventRow[]>
    /**
     * Writes an `external_result` event of a release of the organization, unless the release already has one
     * of this report from `takenSince` on: true when it wrote. Of writers at once, one writes.
     */
    addExternalResult(
        scope: OrgScope,
        releaseId: string,
        result: ExternalResult,
        actor: string,
        now: Date,
        takenSince: Date
    ): Promise<boolean>
}

/** Which of a project's releases to list, and the page: newest first, by creation then id. */
export interface ReleaseListQuery {
    projectId: string
    releaseTypeId?: string
    /** Any of these; all when absent. */
    statuses?: readonly ReleaseStatus[]
    /** Part of the tag. Letters A to Z match in either case, the same on every dialect. */
    search?: string
    limit: number
    /** The last release of the page before. */
    after?: { createdAt: Date; id: string }
}

/**
 * A new release's ids are UUIDs on every dialect: Postgres stores them as uuid, and SQLite and D1 refuse the
 * same input rather than accept what Postgres would not.
 */
export function assertReleaseIds(release: NewRelease) {
    const bad = (['id', 'orgId', 'projectId', 'configRevisionId'] as const).filter(
        (key) => !isUuid(release[key])
    )

    if (bad.length > 0) {
        throw new Error(
            `A release needs UUIDs for ${bad.join(', ')}: got ${bad.map((key) => release[key]).join(', ')}`
        )
    }
}

/** The seed a write that supersedes or restores must carry for its card jobs. */
export function cardSeedOf(write: ReleaseWrite): string | undefined {
    if ((write.supersede || write.restore) && !write.cardSeed) {
        throw new Error('A release write that supersedes or restores needs a cardSeed from the IdGenerator')
    }

    return write.cardSeed
}

/** createRun retries this often when it loses a run-number race or a lock holder finishes meanwhile. */
export const MAX_CREATE_ATTEMPTS = 5

/** How long a claim holds a job: a worker that has not finished it by then may lose it to another. */
export const LOCK_SECONDS = 60

/** Of a job whose last attempt never came back: nothing else says why it is dead. */
export const LAPSED_JOB: JobFailure = {
    code: 'claim_lapsed',
    message:
        'The process running the job stopped, or stalled past its claim, during its last attempt. It is not run again.',
    retryable: false
}

/**
 * What @grantgate/auth needs to run Better Auth on this database: the Drizzle instance, its dialect and
 * the `auth_` tables. The db package never imports Better Auth; the app wires the two together.
 */
export interface AuthDatabase {
    db: unknown
    provider: 'sqlite' | 'pg'
    schema: Record<string, unknown>
    /**
     * Removing a member and changing a role, which never leave an organization with no owner. `on` is `db`,
     * or a transaction opened on it, for the writes to be part of.
     */
    memberWrites(on: unknown): MemberWrites
}

/** Every repository of one database, sharing its connection. */
export type Store = RunStore &
    RunReadStore &
    ReleaseStore &
    ConfigStore &
    SetupRepository &
    ApiTokenRepository &
    AuditStore &
    ConnectionStore &
    ProjectSecretStore &
    CardMessageStore &
    RunCardScanStore &
    LegacyShimStore &
    ProjectRoleStore & { authDatabase: AuthDatabase }
