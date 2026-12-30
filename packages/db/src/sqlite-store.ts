// SPDX-License-Identifier: Apache-2.0
// RunStore on SQLite, shared by better-sqlite3 (Node) and D1 (Workers). The only difference between the
// two is how a group of statements is made atomic: a transaction on better-sqlite3, batch() on D1.
// Nothing here may import Node APIs: the D1 entry bundles this file for Workers.

import { type OrgScope, type RunPatch, readRunReleaseSnapshot, runReleaseSnapshotText } from '@grantgate/core'
import { and, asc, eq, inArray, type SQL, sql } from 'drizzle-orm'
import type { SQLiteAsyncDatabase } from 'drizzle-orm/sqlite-core'
import { isUuid } from './config-store.ts'
import { sqliteDeploymentRunsStand } from './deployment-runs.ts'
import {
    admissionSessionParameters,
    captureSessionAdmission,
    captureSessionJobs
} from './run-admission-session.ts'
import {
    approvalSessionParameters,
    type SessionParameters,
    sqliteApprovalSessionCurrent
} from './run-approval-session.ts'
import { isSqliteBusy, sqliteCode } from './run-callback-result.ts'
import {
    counts,
    lastRunAllows,
    type RunDecisionStore,
    rerunBlocker,
    rerunStillAllows
} from './run-decision.ts'
import { type HoldingRunRow, holdsOf, type TargetRunRow } from './run-holds.ts'
import { prepareReplayExpiry, replayExpiryCutoff } from './run-replay-expiry.ts'
import type { RunWorkStore } from './run-work.ts'
import { jobOpenPredicate, lockHoldingList, reconcilePredicate } from './schema/shared.ts'
import { approval, configRevision, project, release, roleBinding, run, runEvent } from './schema/sqlite.ts'
import { authUser } from './schema/sqlite-auth.ts'
import { appendSqliteCallbackEvent, recordSqliteCallbackMismatch } from './sqlite-callback-event.ts'
import { commitSqliteCallbackResult, commitSqliteCallbackStart } from './sqlite-callback-result.ts'
import { currentProjectAccess } from './sqlite-project-access.ts'
import {
    commitSqliteRunApproval,
    commitSqliteRunCancellation,
    commitSqliteRunRejection,
    completeSqliteRunApproval
} from './sqlite-run-decision.ts'
import {
    databaseClock,
    dispatchEvidenceHolds,
    expiryTime,
    sameRunTarget,
    withinTimeWindow
} from './sqlite-run-guards.ts'
import { commitSqliteChecklistTick, commitSqliteRunFinish } from './sqlite-run-work.ts'
import {
    type CreateRunResult,
    databaseDate,
    type GuardedCallbackResultStore,
    isAdmissionInputMap,
    isTimeWindow,
    type JobClaim,
    type JobFailure,
    type JobRow,
    LAPSED_JOB,
    LOCK_SECONDS,
    MAX_CREATE_ATTEMPTS,
    type NewJob,
    type NewRun,
    type NewRunEvent,
    type RunDetail,
    type RunEventRow,
    type RunRow,
    type RunSource,
    type RunStore,
    type StoredRunDetail,
    TIME_WINDOW_ERROR,
    TRANSITION_TIME_WINDOW_ERROR,
    type Transition
} from './store.ts'

// biome-ignore lint/suspicious/noExplicitAny: both drivers share this base type; run results differ.
export type SqliteDb = SQLiteAsyncDatabase<'sync' | 'async', any, any>

/**
 * A statement in an atomic group, built lazily. On a sync driver (better-sqlite3) `db.run(sql)` executes
 * as soon as it is called, so building it early would run it outside the transaction.
 */
export type Statement = (db: SqliteDb) => unknown

export interface SqliteDriver {
    db: SqliteDb
    /** Runs every statement or none of them, and returns how many rows each one changed. */
    atomic(statements: Statement[]): Promise<number[]>
    /** As `atomic`, with one statement first that returns rows: those, and how many rows each other changed. */
    atomicTaking(take: Statement, rest: Statement[]): Promise<{ rows: unknown[]; changes: number[] }>
    /** Run mutations, verify them, and obtain `result`'s `changed` column from the same atomic group. */
    atomicResult(statements: Statement[], result: SQL): Promise<unknown>
    /** As `atomic`, returning the rows each statement gives back, in the order they were made. */
    atomicRows(statements: Statement[]): Promise<unknown[][]>
    close(): Promise<void>
}

export const iso = (date: Date) => date.toISOString()
const bool = (value: boolean) => (value ? 1 : 0)
export const isoOrNull = (date: Date | null) => (date ? iso(date) : null)
const jsonOrNull = (value: unknown) => (value === null ? null : JSON.stringify(value))
const parse = <T>(text: string | null): T | null => (text === null ? null : (JSON.parse(text) as T))
const date = (text: string | null) => (text === null ? null : new Date(text))
// Keep valid explicit-offset deadlines from older writers, without allowing Date to repair bad dates.
const zonedDeadline =
    /^(?<year>\d{4}|[+-]\d{6})-(?<month>0[1-9]|1[0-2])-(?<day>\d{2})(?:T| +)(?<hour>[01]\d|2[0-4]):(?<minute>[0-5]\d)(?::(?<second>[0-5]\d)(?:\.(?<fraction>\d+))?)? *(?<zone>Z|[+-](?:[01]\d|2[0-3])(?::?[0-5]\d)?)$/i
const tokenExpiry = (text: string | null) => {
    if (typeof text !== 'string') return null
    const parts = zonedDeadline.exec(text)
    if (!parts?.groups || parts[0] !== text) return null
    const { year, month, day, hour, minute, second = '00', fraction = '', zone } = parts.groups
    if (!year || !month || !day || !hour || !minute || !zone || year === '-000000') return null
    if (hour === '24' && (minute !== '00' || second !== '00' || /[1-9]/.test(fraction))) return null
    const numericYear = Number(year)
    // Validate the calendar separately: a local day outside Date's range may be in range after its offset.
    const leap = numericYear % 4 === 0 && (numericYear % 100 !== 0 || numericYear % 400 === 0)
    const monthDays = month === '02' ? (leap ? 29 : 28) : ['04', '06', '09', '11'].includes(month) ? 30 : 31
    if (Number(day) < 1 || Number(day) > monthDays) return null
    const canonicalYear =
        numericYear >= 0 && numericYear <= 9999 ? String(numericYear).padStart(4, '0') : year
    const datePart = `${canonicalYear}-${month}-${day}`
    // Use standard ISO parsing for the actual deadline. The old parser is only a ceiling:
    // normalization must neither revive an unreadable deadline nor extend the credential lifetime.
    const offset = zone.length === 3 ? `${zone}:00` : zone.toUpperCase()
    const millis = fraction.slice(0, 3).padEnd(3, '0')
    const parsed = new Date(`${datePart}T${hour}:${minute}:${second}.${millis}${offset}`)
    const time = parsed.getTime()
    if (time === 8_640_000_000_000_000 && /[1-9]/.test(fraction.slice(3))) return null
    return time <= Date.parse(text) ? parsed : null
}

/** The run columns a patch sets; undefined fields are left alone. */
function patchColumns(patch: RunPatch = {}): Partial<typeof run.$inferInsert> {
    const columns: Partial<typeof run.$inferInsert> = {}
    const set = <K extends keyof typeof columns>(key: K, value: (typeof columns)[K] | undefined) => {
        if (value !== undefined) {
            columns[key] = value
        }
    }

    set('externalRef', patch.externalRef === undefined ? undefined : jsonOrNull(patch.externalRef))
    set('executorState', patch.executorState === undefined ? undefined : jsonOrNull(patch.executorState))
    set('dispatchUncertain', patch.dispatchUncertain)
    set('callbackTokenHash', patch.callbackTokenHash)
    const expiresAt = patch.callbackTokenExpiresAt
    set('callbackTokenExpiresAt', expiresAt == null ? expiresAt : Date.prototype.toISOString.call(expiresAt))
    set('result', patch.result === undefined ? undefined : jsonOrNull(patch.result))

    for (const key of ['startedAt', 'finishedAt', 'timeoutAt', 'nextReconcileAt'] as const) {
        set(key, patch[key] === undefined ? undefined : isoOrNull(patch[key]))
    }

    return columns
}

/** INSERT INTO run_event SELECT … FROM run, so the event exists only when `condition` holds for the run. */
function eventIf(runId: string, event: NewRunEvent, now: Date, condition: SQL): Statement {
    return (db) =>
        db.run(sql`
            INSERT INTO run_event (org_id, run_id, type, from_status, to_status, payload, actor, created_at)
            SELECT org_id, id, ${event.type}, ${event.fromStatus ?? null}, ${event.toStatus ?? null},
                   ${JSON.stringify(event.payload ?? {})}, ${event.actor}, ${iso(now)}
            FROM run WHERE id = ${runId} AND ${condition}`)
}

const runColumns = {
    id: run.id,
    number: run.number,
    status: run.status,
    lockKey: run.lockKey,
    actorId: run.actorId,
    version: run.version
}

/** True only inside the atomic group of the call that wrote this token. */
const ownedBy = (runId: string, token: string) =>
    sql`EXISTS (SELECT 1 FROM run WHERE id = ${runId} AND op_token = ${token})`

const dedupeSkip = sql`ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('pending', 'running') DO NOTHING`
const onConflict = (item: NewJob) =>
    item.onDuplicate === 'skip'
        ? dedupeSkip
        : item.onDuplicate === 'once'
          ? sql`ON CONFLICT (id) DO NOTHING`
          : sql``

/** INSERT INTO job SELECT … WHERE condition. Conflicts fail the group unless the job asks to skip. */
export function jobIf(item: NewJob, condition: ReturnType<typeof sql>): Statement {
    const at = iso(item.runAt)

    return (db) =>
        db.run(sql`
            INSERT INTO job (id, org_id, type, payload, status, priority, run_at, max_attempts, dedupe_key, created_at, updated_at)
            SELECT ${item.id}, ${item.orgId}, ${item.type}, ${JSON.stringify(item.payload)}, 'pending', ${item.priority ?? 0},
                   ${at}, ${item.maxAttempts ?? 5}, ${item.dedupeKey ?? null}, ${at}, ${at}
            WHERE ${condition}
            ${onConflict(item)}`)
}

interface RawJob {
    id: string
    org_id: string | null
    type: string
    status: string
    attempts: number
    max_attempts: number
    payload: string
    dedupe_key: string | null
    run_at: string
    created_at: string
    last_error: string | null
}

const jobColumns = sql.raw(
    'id, org_id, type, status, attempts, max_attempts, payload, dedupe_key, run_at, created_at, last_error'
)

const toJobRow = (row: RawJob): JobRow => ({
    id: row.id,
    orgId: row.org_id,
    type: row.type,
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    payload: JSON.parse(row.payload),
    dedupeKey: row.dedupe_key,
    runAt: new Date(row.run_at),
    createdAt: new Date(row.created_at),
    lastError: row.last_error === null ? null : (JSON.parse(row.last_error) as JobFailure)
})

/** Jobs of these types only (a worker claims the types it has handlers for), or every type. */
const typeFilter = (types?: readonly string[]) =>
    types === undefined
        ? sql`1 = 1`
        : types.length === 0
          ? sql`1 = 0`
          : sql`type IN (${sql.join(
                types.map((type) => sql`${type}`),
                sql`, `
            )})`

/** The job is still running under this claim: this worker, this attempt. */
const heldBy = (claim: JobClaim) =>
    sql`id = ${claim.id} AND status = 'running' AND locked_by = ${claim.worker} AND attempts = ${claim.attempts}`

/** Bound to the exact release row and published revision evaluated by the caller. */
const currentSnapshot = (input: NewRun, admission: NonNullable<NewRun['admission']>) => sql`
    EXISTS (SELECT 1 FROM project WHERE id = ${input.projectId} AND org_id = ${input.orgId}
            AND published_revision_id = ${admission.configRevisionId} AND archived_at IS NULL)
    AND ${
        admission.configDocumentHash === undefined
            ? sql`1 = 1`
            : sql`
        EXISTS (SELECT 1 FROM config_revision WHERE id = ${admission.configRevisionId}
            AND org_id = ${input.orgId} AND project_id = ${input.projectId}
            AND status = 'published' AND document_hash = ${admission.configDocumentHash})`
    }
    AND EXISTS (SELECT 1 FROM release WHERE id = ${input.releaseId} AND org_id = ${input.orgId}
                AND project_id = ${input.projectId} AND revision = ${admission.releaseRevision}
                AND row_version = ${admission.releaseRowVersion})`

/** True where nothing was judged by the release's runs, or they still stand as they were judged. */
const deploymentsStand = (input: NewRun, admission: NonNullable<NewRun['admission']>) =>
    admission.deploymentRuns
        ? sqliteDeploymentRunsStand(
              {
                  orgId: input.orgId,
                  projectId: input.projectId,
                  releaseIds: [input.releaseId],
                  exceptRunId: input.id
              },
              admission.deploymentRuns
          )
        : sql`1 = 1`

const conflictingRunLock = (input: Pick<NewRun, 'lockKey' | 'envKey' | 'envExclusive'>) => sql`
    (${input.lockKey} IS NOT NULL AND lock_key = ${input.lockKey})
    OR (${input.envKey} IS NOT NULL AND env_key = ${input.envKey} AND (env_exclusive = 1 OR ${bool(input.envExclusive)} = 1))`

const databaseInstant = sql`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`

const rerunAllowed = (input: NewRun, admission: NonNullable<NewRun['admission']>) => {
    const sameTarget = sameRunTarget(input, admission)

    if (admission.rerun === 'never_after_success') {
        return sql`NOT EXISTS (SELECT 1 FROM run WHERE ${sameTarget} AND status = 'succeeded')`
    }

    return admission.rerun === 'after_failure' ? lastRunAllows(sameTarget) : sql`1 = 1`
}

/** SQLite and D1 use a write token to keep the events in the same atomic batch as their transitions. */
export function expireApprovals(
    now: Date | null,
    selection: SQL,
    reason: 'approval_expired' | 'config_changed' = 'approval_expired',
    limit?: number,
    guarded?: { runId: string; token: string },
    /** Marks the rows this expires, for a caller that reads them in the same write. */
    token: string = guarded?.token ?? crypto.randomUUID()
): Statement[] {
    const at = now === null ? sql`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')` : sql`${iso(now)}`
    const top = limit === undefined ? sql`` : sql`LIMIT ${limit}`
    // Never move the run back in time, across clock skew or a wait behind an approval.
    const finished = expiryTime(at)
    const winner = guarded ? sql`id = ${guarded.runId} AND op_token = ${token}` : sql`op_token = ${token}`
    const due = reason === 'approval_expired' ? sql`AND expires_at <= ${at}` : sql``
    return [
        (db) =>
            db.run(sql`
            UPDATE run SET status = 'expired', finished_at = ${finished}, updated_at = ${finished},
                           version = version + 1, op_token = ${token}
            WHERE id IN (SELECT id FROM run WHERE status = 'awaiting_approval' ${due}
                         AND (${selection}) ORDER BY expires_at, id ${top})`),
        ...(guarded
            ? [
                  (db: SqliteDb) =>
                      db.run(sql`
                SELECT CASE WHEN changes() <> (SELECT count(*) FROM run WHERE ${winner} AND status = 'expired')
                    THEN json('approval expiry status was not recorded') END`)
              ]
            : []),
        (db) =>
            db.run(sql`
            INSERT INTO run_event (org_id, run_id, type, from_status, to_status, payload, actor, created_at)
            SELECT org_id, id, 'status_changed', 'awaiting_approval', 'expired',
                   ${JSON.stringify({ reason })}, 'system', finished_at
            FROM run WHERE ${winner} AND status = 'expired'`)
    ]
}

/** What a signed-in person writes on a run: their decision or cancellation, and their work on it. */
export type SqliteRunDecisionStore = RunDecisionStore & RunWorkStore

export function createSqliteStore(
    driver: SqliteDriver
): GuardedCallbackResultStore & RunStore & SqliteRunDecisionStore {
    const { db } = driver

    const getRun = async (id: string) =>
        (await db.select(runColumns).from(run).where(eq(run.id, id)).limit(1))[0] as RunRow | undefined

    /**
     * Undefined where the run that was in the way is no longer, or `guard` has stopped holding, so that the
     * insert is tried again and the refusal judged anew.
     */
    async function rerunRefusal(
        input: NewRun,
        admission: NonNullable<NewRun['admission']>,
        guard?: SQL
    ): Promise<CreateRunResult | undefined> {
        if (admission.rerun === 'always') return undefined
        const [blocker] = await db.all<RunRow>(
            rerunBlocker(admission.rerun, sameRunTarget(input, admission), guard)
        )
        return blocker && { created: false, reason: 'rerun', blocker }
    }

    /** Why a run was not inserted, or undefined when the cause is gone and the insert should be retried. */
    async function explain(input: NewRun, session?: SessionParameters): Promise<CreateRunResult | undefined> {
        const a = input.admission
        const access = a
            ? currentProjectAccess(input, a.projectAccess, session ? databaseInstant : a.clock.now())
            : sql`true`
        const owner = sql`EXISTS (SELECT 1 FROM project WHERE id = ${input.projectId}
            AND org_id = ${input.orgId})`
        const guarded = session
            ? sql`${sqliteApprovalSessionCurrent(session)} AND ${access} AND ${owner}`
            : sql`true`
        // A closed window comes before the lock and the rerun rule: it kept the write from expiring an overdue
        // approval, so the caller has to judge again what holds the run back.
        const windowOpen = a?.timeWindow ? withinTimeWindow(a.timeWindow) : sql`1 = 1`
        if (session && a) {
            // Prefer a same-scope replay over a lock holder in the same statement snapshot.
            const [row] = await db.all<
                RunRow & { requestHash: string | null; matchesKey: number; replay: number }
            >(sql`
                WITH scoped AS (
                    SELECT id, number, status, lock_key AS lockKey, actor_id AS actorId, version,
                        request_hash AS requestHash, idempotency_key IS ${input.idempotencyKey ?? null} AS matchesKey,
                        (actor_id = ${input.actorId} AND (id = ${input.id}
                            OR idempotency_key IS ${input.idempotencyKey ?? null} AND idempotency_key IS NOT NULL)) AS replay,
                        (status IN (${lockHoldingList}) AND (${conflictingRunLock(input)})) AS holds
                    FROM run WHERE org_id = ${input.orgId} AND project_id = ${input.projectId}
                )
                SELECT id, number, status, lockKey, actorId, version, requestHash, matchesKey, replay
                FROM scoped WHERE ${guarded} AND (replay OR (holds AND ${windowOpen} AND ${currentSnapshot(input, a)}
                    AND ${deploymentsStand(input, a)}
                    AND NOT EXISTS (SELECT 1 FROM run WHERE id = ${input.id}
                        OR (org_id = ${input.orgId} AND idempotency_key = ${input.idempotencyKey ?? null}))))
                ORDER BY replay DESC, CASE WHEN id = ${input.id} THEN 0 ELSE 1 END LIMIT 1`)
            if (row) {
                const { requestHash, matchesKey, replay, ...existing } = row
                if (!replay) return { created: false, reason: 'locked', holder: existing }
                return {
                    created: false,
                    reason: 'duplicate',
                    existing,
                    ...(input.idempotencyKey != null && matchesKey ? { requestHash } : {})
                }
            }
            // Diagnose every remaining reason in one statement, without returning a run row. The run a rerun
            // refusal names is read by a second one, which has to pass the same guard.
            const [state] = await db.all<{
                live: number
                access: number
                snapshot: number
                owned: number
                collision: number
                scoped: number
                blocked: number
                scoped_holder: number
                rerun: number
                window_open: number
                deployed: number
            }>(sql`
                SELECT (${sqliteApprovalSessionCurrent(session)}) AS live, (${access}) AS access,
                    (${currentSnapshot(input, a)}) AS snapshot, (${owner}) AS owned,
                    (${deploymentsStand(input, a)}) AS deployed,
                    EXISTS (SELECT 1 FROM run WHERE id = ${input.id}
                        OR (org_id = ${input.orgId} AND idempotency_key = ${input.idempotencyKey ?? null})) AS collision,
                    EXISTS (SELECT 1 FROM run WHERE org_id = ${input.orgId} AND project_id = ${input.projectId}
                        AND actor_id = ${input.actorId}
                        AND (id = ${input.id} OR idempotency_key = ${input.idempotencyKey ?? null})) AS scoped,
                    EXISTS (SELECT 1 FROM run WHERE status IN (${lockHoldingList})
                        AND (${conflictingRunLock(input)})) AS blocked,
                    EXISTS (SELECT 1 FROM run WHERE status IN (${lockHoldingList})
                        AND (${conflictingRunLock(input)}) AND org_id = ${input.orgId}
                        AND project_id = ${input.projectId}) AS scoped_holder,
                    (${rerunAllowed(input, a)}) AS rerun,
                    (${windowOpen}) AS window_open`)
            if (!state?.live) return { created: false, reason: 'session_changed' }
            if (!state.access) return { created: false, reason: 'access_changed' }
            if (state.scoped && state.owned) return undefined
            if (!state.snapshot) return { created: false, reason: 'stale' }
            if (state.collision) return { created: false, reason: 'key_conflict' }
            if (!state.window_open) return { created: false, reason: 'outside_window' }
            // Before the lock and the rerun rule: a run that moved may be what now holds either.
            if (!state.deployed) return { created: false, reason: 'deployments_changed' }
            if (state.scoped_holder) return undefined
            if (state.blocked) return { created: false, reason: 'lock_conflict' }
            if (!state.rerun) return rerunRefusal(input, a, guarded)
            return undefined
        } else {
            if (a) {
                const [state] = await db.all<{ current: number }>(sql`SELECT (${access}) AS current`)
                if (!state?.current) return { created: false, reason: 'access_changed' }
            }
            // A replay still holds its own lock, and must get its run back before any conflict is reported.
            const sameId = await getRun(input.id)
            const existing =
                input.idempotencyKey && (await findRunRequest({ orgId: input.orgId }, input.idempotencyKey))
            if (sameId && (!existing || existing.run.id !== sameId.id)) {
                return { created: false, reason: 'duplicate', existing: sameId }
            }

            if (existing) {
                return {
                    created: false,
                    reason: 'duplicate',
                    existing: existing.run,
                    requestHash: existing.requestHash
                }
            }
        }

        if (input.admission) {
            const [state] = await db.all<{ current: number }>(sql`
                SELECT (${currentSnapshot(input, input.admission)}) AS current`)
            if (!state?.current) return { created: false, reason: 'stale' }
        }

        if (a?.timeWindow) {
            const [state] = await db.all<{ open: number }>(sql`SELECT (${windowOpen}) AS open`)
            if (!state?.open) return { created: false, reason: 'outside_window' }
        }

        if (a) {
            const [state] = await db.all<{ stands: number }>(
                sql`SELECT (${deploymentsStand(input, a)}) AS stands`
            )
            if (!state?.stands) return { created: false, reason: 'deployments_changed' }
        }

        const holders = await db.all<RunRow>(sql`
            SELECT id, number, status, lock_key AS lockKey, actor_id AS actorId, version FROM run
            WHERE status IN (${lockHoldingList})
              AND (${conflictingRunLock(input)})
            LIMIT 1`)

        if (holders[0]) return { created: false, reason: 'locked', holder: holders[0] }
        if (input.admission) {
            const [state] = await db.all<{ allowed: number }>(
                sql`SELECT (${rerunAllowed(input, input.admission)}) AS allowed`
            )
            if (!state?.allowed) return rerunRefusal(input, input.admission)
        }
        return undefined
    }

    const findRunHolds: RunStore['findRunHolds'] = async (query) => {
        // An overdue approval holds nothing: the write expires it first.
        const live = sql`NOT (status = 'awaiting_approval' AND expires_at IS NOT NULL
            AND expires_at <= ${iso(query.now)})`
        const [lock] = await db.all<RunRow>(sql`
            SELECT id, number, status FROM run
            WHERE org_id = ${query.orgId} AND project_id = ${query.projectId}
              AND status IN (${lockHoldingList}) AND (${conflictingRunLock(query)}) AND ${live}
            LIMIT 1`)
        const [rerun] =
            query.rerun === 'always'
                ? []
                : await db.all<RunRow>(
                      rerunBlocker(query.rerun, sql`${sameRunTarget(query, query)} AND ${live}`)
                  )
        const held = (row: RunRow | undefined) =>
            row ? { id: row.id, number: row.number, status: row.status } : null

        return { lock: held(lock), rerun: held(rerun) }
    }

    const findReleaseHolds: RunStore['findReleaseHolds'] = async (query) => {
        const { targets } = query
        if (!targets.length) return []
        const live = sql`NOT (status = 'awaiting_approval' AND expires_at IS NOT NULL
            AND expires_at <= ${iso(query.now)})`
        // Off their indexes, which would walk the project's whole history: the locks and the release have
        // their own.
        const inProject = sql`+org_id = ${query.orgId} AND +project_id = ${query.projectId}`
        /** The runs that hold one of the targets' keys of one kind. As one value: D1 takes 100 in a query. */
        const holding = (column: 'lock_key' | 'env_key', name: 'lockKey' | 'envKey') => {
            const keys = JSON.stringify([...new Set(targets.flatMap((target) => target[name] ?? []))])

            return sql`SELECT id, number, status, lock_key AS lockKey, env_key AS envKey,
                    env_exclusive AS envExclusive
                FROM run
                WHERE ${sql.identifier(column)} IN (SELECT value FROM json_each(${keys}))
                  AND status IN (${lockHoldingList}) AND ${inProject} AND ${live}`
        }
        // Two reads as one: each then goes by the index of its own locks.
        const holders = await db.all<HoldingRunRow>(
            sql`${holding('lock_key', 'lockKey')} UNION ${holding('env_key', 'envKey')} ORDER BY number`
        )
        const runs = targets.every(({ rerun }) => rerun === 'always')
            ? []
            : await db.all<TargetRunRow>(sql`
                SELECT id, number, status, action_id AS actionId, environment_id AS environmentId,
                    (${counts}) AS counted
                FROM run
                WHERE ${inProject} AND release_id = ${query.releaseId}
                  AND release_revision = ${query.releaseRevision} AND ${live}`)

        return holdsOf(targets, holders, runs)
    }

    const findRunRequest: RunStore['findRunRequest'] = async ({ orgId }, key, target) => {
        const access = target?.access
        if (access && !Number.isFinite(access.at.getTime())) return undefined
        const session = access?.session && approvalSessionParameters({ orgId }, access.session)
        if (access?.session && (!session || session.userId !== access.userId)) return undefined
        const expiries = access?.roleExpiries
        const matchingExpiries =
            target && access && expiries
                ? access.roles.map((role) => {
                      const expiry = expiries[role]
                      if (expiry === undefined || (expiry !== null && !Number.isFinite(expiry.getTime())))
                          return sql`false`
                      return sql`EXISTS (SELECT 1 FROM ${roleBinding}
                    WHERE ${roleBinding.orgId} = ${orgId} AND ${roleBinding.projectId} = ${target.projectId}
                        AND ${roleBinding.subjectId} = ${access.userId} AND ${roleBinding.subjectType} = 'user'
                        AND ${roleBinding.role} = ${role}
                        AND ${roleBinding.expiresAt} IS ${expiry?.toISOString() ?? null})`
                  })
                : []
        const [row] = await db
            .select({
                ...runColumns,
                requestHash: run.requestHash,
                approvalDueAt: run.expiresAt,
                deadlineIsBlob: sql<number>`typeof(${run.expiresAt}) = 'blob'`
            })
            .from(run)
            .where(
                and(
                    eq(run.orgId, orgId),
                    eq(run.idempotencyKey, key),
                    target && eq(run.projectId, target.projectId),
                    target && eq(run.releaseId, target.releaseId),
                    target &&
                        sql`EXISTS (
                        SELECT 1 FROM ${project} JOIN ${release}
                            ON ${release.projectId} = ${project.id} AND ${release.orgId} = ${project.orgId}
                        WHERE ${project.id} = ${run.projectId} AND ${project.orgId} = ${run.orgId}
                            AND ${release.id} = ${run.releaseId}
                    )`,
                    target &&
                        access &&
                        currentProjectAccess({ orgId, projectId: target.projectId }, access, access.at),
                    ...matchingExpiries,
                    session && access && sqliteApprovalSessionCurrent(session, sql`${iso(access.at)}`, false)
                )
            )
            .limit(1)
        if (!row) return undefined
        const { requestHash, approvalDueAt, deadlineIsBlob, ...existing } = row
        // SQLite orders BLOB values after any TEXT cutoff, regardless of their bytes.
        return {
            requestHash,
            run: existing as RunRow,
            ...(target && { approvalDueAt: deadlineIsBlob ? Number.POSITIVE_INFINITY : approvalDueAt })
        }
    }

    return {
        async databaseTime() {
            const [clock] = await db.all<{ now: number }>(sql`SELECT (${databaseClock}) AS now`)
            return databaseDate(clock?.now)
        },
        commitCallbackResult: (input) => commitSqliteCallbackResult(driver, input),
        commitCallbackStart: (input) => commitSqliteCallbackStart(driver, input),
        appendCallbackEvent: (input) => appendSqliteCallbackEvent(driver, input, jobIf),
        recordCallbackMismatch: (input) => recordSqliteCallbackMismatch(driver, input),
        async getRunDecisionRevision({ orgId, projectId }, revisionId) {
            if (![orgId, projectId, revisionId].every(isUuid)) return undefined
            const [row] = await db
                .select({ document: configRevision.document, documentHash: configRevision.documentHash })
                .from(configRevision)
                .innerJoin(
                    project,
                    and(eq(project.id, configRevision.projectId), eq(project.orgId, configRevision.orgId))
                )
                .where(
                    and(
                        eq(configRevision.id, revisionId),
                        eq(configRevision.projectId, projectId),
                        eq(configRevision.orgId, orgId),
                        inArray(configRevision.status, ['published', 'superseded'])
                    )
                )
                .limit(1)
            if (!row?.documentHash) return undefined
            return { document: row.document, documentHash: row.documentHash }
        },
        commitRunRejection: (scope, input) => commitSqliteRunRejection(driver, scope, input),
        commitRunApproval: (scope, input) => commitSqliteRunApproval(driver, scope, input),
        completeRunApproval: (scope, input) => completeSqliteRunApproval(driver, scope, input),
        commitRunCancellation: (scope, input) => commitSqliteRunCancellation(driver, scope, input),
        commitChecklistTick: (scope, input) => commitSqliteChecklistTick(driver, scope, input),
        commitRunFinish: (scope, input) => commitSqliteRunFinish(driver, scope, input),
        async expireDueApprovals(now, limit) {
            if (!Number.isSafeInteger(limit) || limit < 1) return []
            // One event was written for each run expired, the last the group wrote.
            const ids = await driver.atomicResult(
                expireApprovals(now, sql`1 = 1`, 'approval_expired', limit),
                sql`SELECT json_group_array(run_id) AS changed
                    FROM (SELECT run_id FROM run_event ORDER BY id DESC LIMIT changes())`
            )
            return JSON.parse(String(ids ?? '[]')) as string[]
        },
        async expireRunApproval({ orgId }, id, now) {
            const [expired] = await driver.atomic(
                expireApprovals(
                    now,
                    sql`
                org_id = ${orgId} AND id = ${id} AND EXISTS (
                    SELECT 1 FROM project AS owner WHERE owner.id = run.project_id AND owner.org_id = run.org_id
                )`
                )
            )
            return expired === 1
        },
        async expireRunApprovalForReplay(scope, evidence, cutoff = null) {
            const dueAt = replayExpiryCutoff(cutoff)
            if (dueAt === undefined) return false
            const input = prepareReplayExpiry(scope, evidence)
            if (!input) return false
            const { orgId, runId, runVersion, projectId, releaseId, requestKey, requestHash, actorId } = input
            const token = crypto.randomUUID()
            const valid = sql`
                id = ${runId} AND org_id = ${orgId} AND project_id = ${projectId} AND release_id = ${releaseId}
                AND idempotency_key = ${requestKey} AND request_hash = ${requestHash}
                AND actor_id = ${actorId} AND source = 'web'
                AND EXISTS (SELECT 1 FROM project AS owner JOIN release AS target
                    ON target.project_id = owner.id AND target.org_id = owner.org_id
                    WHERE owner.id = run.project_id AND owner.org_id = run.org_id AND target.id = run.release_id)
                AND created_at >= '0001-' AND created_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+0 seconds')
                AND updated_at >= '0001-' AND updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0 seconds')
                AND ${currentProjectAccess(input, input.access, databaseInstant, input.qualifyingRoles)}
                AND ${sqliteApprovalSessionCurrent(input.session)}`
            try {
                const changed = await driver.atomicResult(
                    expireApprovals(
                        dueAt,
                        sql`${valid} AND version = ${runVersion}`,
                        'approval_expired',
                        undefined,
                        { runId, token }
                    ),
                    sql`SELECT CASE WHEN changes() <> (SELECT count(*) FROM run
                        WHERE id = ${runId} AND op_token = ${token}) OR (changes() = 1 AND NOT EXISTS (SELECT 1 FROM run
                        WHERE id = ${runId} AND op_token = ${token} AND status = 'expired'
                        AND version = ${runVersion + 1} AND (${valid})
                        AND EXISTS (SELECT 1 FROM run_event AS event WHERE event.id = last_insert_rowid()
                            AND event.run_id = run.id AND event.org_id = run.org_id AND event.type = 'status_changed'
                            AND event.from_status = 'awaiting_approval' AND event.to_status = 'expired'
                            AND event.actor = 'system' AND event.payload = ${JSON.stringify({ reason: 'approval_expired' })}
                            AND event.created_at = run.finished_at AND run.finished_at = run.updated_at)))
                        THEN json('approval expiry event was not recorded') ELSE changes() END AS changed`
                )
                return changed === 1
            } catch {
                throw new Error('Could not confirm replay approval expiry. Retry the original request.')
            }
        },
        findRunHolds,
        findReleaseHolds,
        findRunRequest,
        async getRunAdmission({ orgId }, id) {
            const [row] = await db
                .select({
                    projectId: run.projectId,
                    releaseId: run.releaseId,
                    actionId: run.actionId,
                    environmentId: run.environmentId,
                    configRevisionId: run.configRevisionId,
                    releaseRevision: run.releaseRevision,
                    releaseSnapshot: run.releaseSnapshot,
                    inputs: run.inputs,
                    reason: run.reason,
                    approvalsRequired: run.approvalsRequired,
                    expiresAt: run.expiresAt,
                    queuedAt: run.queuedAt,
                    dispatchAt: run.dispatchAt
                })
                .from(run)
                .innerJoin(project, and(eq(project.id, run.projectId), eq(project.orgId, run.orgId)))
                .where(and(eq(run.orgId, orgId), eq(run.id, id)))
                .limit(1)
            if (!row?.configRevisionId || row.releaseRevision === null || row.inputs === null)
                return undefined
            let inputs: unknown
            try {
                inputs = JSON.parse(row.inputs)
            } catch {
                // A malformed row is not a usable dispatch snapshot.
                return undefined
            }
            if (!isAdmissionInputMap(inputs)) return undefined
            const expiresAt = date(row.expiresAt)
            const queuedAt = date(row.queuedAt)
            const dispatchAt = date(row.dispatchAt)
            if (
                [expiresAt, queuedAt, dispatchAt].some(
                    (value) => value !== null && !Number.isFinite(value.getTime())
                )
            )
                return undefined
            const { releaseSnapshot, ...admitted } = row
            const kept = readRunReleaseSnapshot(releaseSnapshot)
            return {
                ...admitted,
                ...(kept && { releaseSnapshot: kept }),
                configRevisionId: row.configRevisionId,
                releaseRevision: row.releaseRevision,
                inputs,
                expiresAt,
                queuedAt,
                dispatchAt
            }
        },
        async getRunApprovalDecision({ orgId }, runId, approverId) {
            if (![orgId, runId, approverId].every(isUuid)) return undefined
            // SQLite can hold distinct rows that differ only in case. Use exact lookup and join keys
            // rather than redirecting an authorized identifier to a different stored row.
            const [vote] = await db
                .select({ decision: approval.decision })
                .from(approval)
                .innerJoin(run, and(eq(run.id, approval.subjectId), eq(run.orgId, approval.orgId)))
                .innerJoin(project, and(eq(project.id, run.projectId), eq(project.orgId, run.orgId)))
                .where(
                    and(
                        eq(approval.orgId, orgId),
                        eq(approval.subjectType, 'run'),
                        eq(approval.subjectId, runId),
                        eq(approval.kind, 'standard'),
                        eq(approval.approverId, approverId)
                    )
                )
                .limit(1)
            return vote?.decision === 'approved' || vote?.decision === 'rejected' ? vote.decision : undefined
        },
        async listRunStandardApprovers({ orgId }, runId) {
            if (!isUuid(orgId) || !isUuid(runId)) return []
            const votes = await db
                .select({ approverId: approval.approverId })
                .from(approval)
                .innerJoin(run, and(eq(run.id, approval.subjectId), eq(run.orgId, approval.orgId)))
                .innerJoin(project, and(eq(project.id, run.projectId), eq(project.orgId, run.orgId)))
                .where(
                    and(
                        eq(approval.orgId, orgId),
                        eq(approval.subjectType, 'run'),
                        eq(approval.subjectId, runId),
                        eq(approval.kind, 'standard'),
                        eq(approval.decision, 'approved')
                    )
                )
                .orderBy(asc(approval.approverId))
            return votes.map(({ approverId }) => approverId)
        },
        async getRunPeople({ orgId }, runId) {
            if (!isUuid(orgId) || !isUuid(runId)) return undefined
            const owned = and(eq(run.orgId, orgId), eq(run.id, runId))
            const inProject = and(eq(project.id, run.projectId), eq(project.orgId, run.orgId))
            const [row] = await db
                .select({ actorId: run.actorId, source: run.source })
                .from(run)
                .innerJoin(project, inProject)
                .where(owned)
                .limit(1)
            if (!row) return undefined

            const account = {
                name: authUser.name,
                email: sql<string | null>`CASE WHEN ${authUser.emailVerified} = 1 THEN ${authUser.email} END`
            }
            const requesterId = row.actorId.startsWith('user:') ? row.actorId.slice('user:'.length) : ''
            const [requester] = isUuid(requesterId)
                ? await db
                      .select({ id: authUser.id, ...account })
                      .from(authUser)
                      .where(eq(authUser.id, requesterId))
                      .limit(1)
                : []
            const approvers = await db
                .select({ id: approval.approverId, ...account })
                .from(approval)
                .innerJoin(run, and(eq(run.id, approval.subjectId), eq(run.orgId, approval.orgId)))
                .innerJoin(project, inProject)
                .leftJoin(authUser, eq(authUser.id, approval.approverId))
                .where(
                    and(
                        owned,
                        eq(approval.subjectType, 'run'),
                        eq(approval.subjectId, runId),
                        eq(approval.kind, 'standard'),
                        eq(approval.decision, 'approved')
                    )
                )
                .orderBy(asc(approval.approverId))

            return { source: row.source as RunSource, requester: requester ?? null, approvers }
        },
        async createRun(proposed: NewRun, proposedJobs: readonly NewJob[] = []): Promise<CreateRunResult> {
            const input = captureSessionAdmission(proposed)
            const now = iso(input.now)
            const a = input.admission
            if (!isTimeWindow(a?.timeWindow)) throw new Error(TIME_WINDOW_ERROR)
            const session = admissionSessionParameters(input)
            if (session === null) return { created: false, reason: 'session_changed' }
            const jobs = session ? captureSessionJobs(proposedJobs) : proposedJobs
            // Written out before any wait, as the rest of what was admitted is.
            const kept = a?.releaseSnapshot ? runReleaseSnapshotText(a.releaseSnapshot) : null
            const expired: string[] = []
            const answer = (result: CreateRunResult) => (expired.length > 0 ? { ...result, expired } : result)

            for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt += 1) {
                const token = crypto.randomUUID()
                const expiredBy = crypto.randomUUID()
                const checkedAt = session ? input.now : (a?.clock.now() ?? input.now)
                const insertRun: Statement = (db) =>
                    db.run(sql`
                        INSERT INTO run (id, org_id, project_id, number, action_id, release_id, environment_id, status,
                                         lock_key, env_key, env_exclusive, op_token, actor_id, source, idempotency_key,
                                         request_hash, config_revision_id, release_revision, release_snapshot, inputs,
                                         reason, approvals_required, expires_at, queued_at, dispatch_at, created_at,
                                         updated_at)
                        SELECT ${input.id}, ${input.orgId}, ${input.projectId},
                               (SELECT COALESCE(MAX(number), 0) + 1 FROM run WHERE project_id = ${input.projectId}),
                               ${input.actionId}, ${input.releaseId}, ${input.environmentId}, ${input.status},
                               ${input.lockKey}, ${input.envKey}, ${bool(input.envExclusive)}, ${token}, ${input.actorId},
                               ${input.source}, ${input.idempotencyKey ?? null},
                               ${a?.requestHash ?? null}, ${a?.configRevisionId ?? null}, ${a?.releaseRevision ?? null},
                               ${kept}, ${a ? JSON.stringify(a.inputs) : null}, ${a?.reason ?? null},
                               ${a?.approvalsRequired ?? 0},
                               ${isoOrNull(a?.expiresAt ?? null)}, ${isoOrNull(a?.queuedAt ?? null)},
                               ${isoOrNull(a?.dispatchAt ?? null)}, ${now}, ${now}
                        WHERE ${a ? currentSnapshot(input, a) : sql`1 = 1`}
                          AND ${session ? sqliteApprovalSessionCurrent(session) : sql`1 = 1`}
                          AND ${a ? currentProjectAccess(input, a.projectAccess, session ? databaseInstant : checkedAt) : sql`1 = 1`}
                          AND ${a ? rerunAllowed(input, a) : sql`1 = 1`}
                          AND ${a?.timeWindow ? withinTimeWindow(a.timeWindow) : sql`1 = 1`}
                          AND ${a ? deploymentsStand(input, a) : sql`1 = 1`}
                          AND (${input.envKey} IS NULL OR NOT EXISTS (
                            SELECT 1 FROM run WHERE env_key = ${input.envKey} AND status IN (${lockHoldingList})
                              AND (env_exclusive = 1 OR ${bool(input.envExclusive)} = 1)))
                        ON CONFLICT DO NOTHING`)

                // Overdue approvals in the way expire with the write. A session or windowed one judges their
                // deadline by the database's clock, and only while its window is open. The insert's guards are
                // repeated here, each on its own reading of the clock: see RunAdmission.timeWindow.
                const expiry = a
                    ? expireApprovals(
                          session || a.timeWindow ? null : checkedAt,
                          sql`org_id = ${input.orgId} AND project_id = ${input.projectId}
                        AND ((${conflictingRunLock(input)}) OR (${a.rerun === 'after_failure' ? sameRunTarget(input, a) : sql`false`}))
                        AND (${currentSnapshot(input, a)}) AND ${session ? sqliteApprovalSessionCurrent(session) : sql`1 = 1`}
                        AND (${currentProjectAccess(input, a.projectAccess, session ? databaseInstant : checkedAt)})
                        AND ${a.timeWindow ? withinTimeWindow(a.timeWindow) : sql`1 = 1`}
                        AND ${deploymentsStand(input, a)}`,
                          'approval_expired',
                          undefined,
                          undefined,
                          expiredBy
                      )
                    : []
                const changes = await driver.atomic([
                    ...expiry,
                    insertRun,
                    ...(a
                        ? [
                              eventIf(
                                  input.id,
                                  { type: 'status_changed', toStatus: input.status, actor: input.actorId },
                                  input.now,
                                  sql`op_token = ${token}`
                              )
                          ]
                        : []),
                    ...jobs.map((item) => jobIf(item, ownedBy(input.id, token)))
                ])

                // Looked for only where the write says there is one.
                if (expiry.length > 0 && changes[0]) {
                    const rows = await db.all<{ id: string }>(
                        sql`SELECT id FROM run WHERE project_id = ${input.projectId} AND op_token = ${expiredBy}
                            AND status = 'expired'`
                    )
                    expired.push(...rows.map((row) => row.id))
                }

                if (changes[expiry.length] === 1) {
                    return answer({ created: true, run: (await getRun(input.id)) as RunRow })
                }

                const conflict = await explain(input, session)

                if (conflict) {
                    return answer(conflict)
                }
                // Lost a run-number race, or the holder finished in between: try again.
            }

            throw new Error(`Run ${input.id} could not be created after ${MAX_CREATE_ATTEMPTS} attempts`)
        },

        async transition(
            { id, from, to, now, expectedVersion, patch, events = [], timeWindow, evidence }: Transition,
            jobs: readonly NewJob[] = []
        ) {
            const window =
                timeWindow == null ? timeWindow : { from: timeWindow.from, until: timeWindow.until }
            if (!isTimeWindow(window)) throw new Error(TRANSITION_TIME_WINDOW_ERROR)
            const token = crypto.randomUUID()
            const update: Statement = (db) =>
                db
                    .update(run)
                    .set({
                        ...patchColumns(patch),
                        status: to,
                        updatedAt: iso(now),
                        version: sql`${run.version} + 1`,
                        opToken: token
                    })
                    .where(
                        and(
                            eq(run.id, id),
                            inArray(run.status, [...from]),
                            expectedVersion === undefined ? undefined : eq(run.version, expectedVersion),
                            window ? withinTimeWindow(window) : undefined,
                            evidence ? dispatchEvidenceHolds(evidence, id) : undefined
                        )
                    )

            try {
                const changes = await driver.atomic([
                    update,
                    ...events.map((event) => eventIf(id, event, now, sql`op_token = ${token}`)),
                    ...jobs.map((item) => jobIf(item, ownedBy(id, token)))
                ])

                return changes[0] === 1
            } catch (error) {
                // The group is one transaction, so a busy database wrote none of it: no verdict on the claim.
                // D1 errors carry no code, and are passed on.
                if (evidence && isSqliteBusy(sqliteCode(error))) return false
                throw error
            }
        },

        async getDispatchState({ orgId }, query) {
            const { runId, projectId, releaseId, releaseRevision, rerun } = query
            if (![orgId, runId, projectId, releaseId].every(isUuid)) return undefined
            const sameTarget = sameRunTarget({ ...query, orgId }, { releaseRevision })
            const [row] = await db.all<{ archived: number; rerunAllowed: number }>(sql`
                SELECT archived_at IS NOT NULL AS archived,
                       (${rerunStillAllows(rerun, sql`${runId}`, sameTarget)}) AS rerunAllowed
                FROM project WHERE id = ${projectId} AND org_id = ${orgId}
                    AND EXISTS (SELECT 1 FROM run WHERE id = ${runId} AND ${sameTarget})`)
            return row && { archived: !!row.archived, rerunAllowed: !!row.rerunAllowed }
        },

        async getRunDetail(id: string): Promise<StoredRunDetail | undefined> {
            const [row] = await db.select().from(run).where(eq(run.id, id)).limit(1)

            const deadline = tokenExpiry(row?.callbackTokenExpiresAt ?? null)

            return (
                row && {
                    id: row.id,
                    orgId: row.orgId,
                    projectId: row.projectId,
                    releaseId: row.releaseId,
                    configRevisionId: row.configRevisionId,
                    number: row.number,
                    status: row.status as RunDetail['status'],
                    actorId: row.actorId,
                    version: row.version,
                    externalRef: parse(row.externalRef),
                    executorState: parse(row.executorState),
                    dispatchUncertain: row.dispatchUncertain,
                    callbackTokenHash: row.callbackTokenHash,
                    callbackTokenExpiresAt: deadline,
                    guardedCallbackDeadline:
                        deadline &&
                        row.callbackTokenExpiresAt === iso(deadline) &&
                        row.callbackTokenExpiresAt.length === 24 &&
                        !row.callbackTokenExpiresAt.startsWith('0000-')
                            ? deadline
                            : null,
                    result: parse(row.result),
                    startedAt: date(row.startedAt),
                    finishedAt: date(row.finishedAt),
                    timeoutAt: date(row.timeoutAt),
                    nextReconcileAt: date(row.nextReconcileAt),
                    createdAt: new Date(row.createdAt),
                    updatedAt: new Date(row.updatedAt)
                }
            )
        },

        async appendRunEvent(runId: string, event: NewRunEvent, now: Date) {
            const [changes] = await driver.atomic([eventIf(runId, event, now, sql`1 = 1`)])

            return changes === 1
        },

        async listRunEvents(runId: string): Promise<RunEventRow[]> {
            const rows = await db
                .select()
                .from(runEvent)
                .where(eq(runEvent.runId, runId))
                .orderBy(asc(runEvent.id))

            return rows.map(({ orgId: _org, ...row }) => ({
                ...row,
                type: row.type as RunEventRow['type'],
                fromStatus: row.fromStatus as RunEventRow['fromStatus'],
                toStatus: row.toStatus as RunEventRow['toStatus'],
                payload: JSON.parse(row.payload) as Record<string, unknown>,
                createdAt: new Date(row.createdAt)
            }))
        },

        async enqueue(item: NewJob) {
            const changes = await driver.atomic([jobIf({ onDuplicate: 'skip', ...item }, sql`1 = 1`)])

            return changes[0] === 1
        },

        async hasOpenJob(scope: OrgScope, prefix: string) {
            // A range over the index of open jobs by dedupe key: no key has a character above this one.
            const rows = await db.all(sql`
                SELECT 1 FROM job
                WHERE ${jobOpenPredicate} AND dedupe_key >= ${prefix} AND dedupe_key < ${`${prefix}\u{10FFFF}`}
                  AND org_id = ${scope.orgId}
                LIMIT 1`)

            return rows.length === 1
        },

        async claimJobs(
            worker: string,
            limit: number,
            now: Date,
            types?: readonly string[],
            ended?: (dead: JobRow[]) => void
        ) {
            // SQLite has one writer, so a single UPDATE … RETURNING is already exclusive.
            const at = iso(now)
            const lockedUntil = iso(new Date(now.getTime() + LOCK_SECONDS * 1000))
            const ofType = typeFilter(types)

            const dead = await db.all<RawJob>(sql`
                UPDATE job SET status = 'dead', finished_at = ${at}, updated_at = ${at},
                    last_error = CASE WHEN status = 'running' THEN ${JSON.stringify(LAPSED_JOB)}
                                      ELSE last_error END
                WHERE attempts >= max_attempts AND ${ofType}
                  AND (status = 'pending' OR (status = 'running' AND locked_until < ${at}))
                RETURNING ${jobColumns}`)

            // Said before the claim, which may fail: these are dead either way.
            if (dead.length > 0) ended?.(dead.map(toJobRow))

            const rows = await db.all<RawJob>(sql`
                UPDATE job SET status = 'running', locked_by = ${worker}, locked_until = ${lockedUntil},
                               attempts = attempts + 1, updated_at = ${at}
                WHERE id IN (
                    SELECT id FROM job
                    WHERE attempts < max_attempts AND ${ofType}
                      AND ((status = 'pending' AND run_at <= ${at}) OR (status = 'running' AND locked_until < ${at}))
                    ORDER BY priority DESC, run_at LIMIT ${limit}
                )
                RETURNING ${jobColumns}`)

            return rows.map(toJobRow)
        },

        async completeJob(claim: JobClaim, now: Date) {
            const at = iso(now)
            const rows = await db.all(sql`
                UPDATE job SET status = 'succeeded', finished_at = ${at}, updated_at = ${at},
                               locked_by = NULL, locked_until = NULL
                WHERE ${heldBy(claim)}
                RETURNING id`)

            return rows.length === 1
        },

        async failJob(claim: JobClaim, failure: JobFailure, retryAt: Date | null, now: Date) {
            const at = iso(now)
            const retry = retryAt ? iso(retryAt) : null
            const rows = await db.all(sql`
                UPDATE job SET
                    status = CASE WHEN ${retry} IS NOT NULL AND attempts < max_attempts THEN 'pending' ELSE 'dead' END,
                    finished_at = CASE WHEN ${retry} IS NOT NULL AND attempts < max_attempts THEN NULL ELSE ${at} END,
                    run_at = COALESCE(${retry}, run_at),
                    last_error = ${JSON.stringify(failure)}, updated_at = ${at},
                    locked_by = NULL, locked_until = NULL
                WHERE ${heldBy(claim)}
                RETURNING id`)

            return rows.length === 1
        },

        async deferJob(claim: JobClaim, runAt: Date, now: Date) {
            const rows = await db.all(sql`
                UPDATE job SET status = 'pending', run_at = ${iso(runAt)}, attempts = attempts - 1,
                               locked_by = NULL, locked_until = NULL, updated_at = ${iso(now)}
                WHERE ${heldBy(claim)}
                RETURNING id`)

            return rows.length === 1
        },

        async amendJob(id: string, attempts: number, payload: unknown, now: Date) {
            const rows = await db.all(sql`
                UPDATE job SET payload = ${JSON.stringify(payload)}, updated_at = ${iso(now)}
                WHERE id = ${id} AND status = 'running' AND attempts = ${attempts}
                RETURNING id`)

            return rows.length === 1
        },

        async pruneJobs(before: { succeeded: Date; dead: Date }) {
            const rows = await db.all(sql`
                DELETE FROM job
                WHERE (status = 'succeeded' AND finished_at < ${iso(before.succeeded)})
                   OR (status = 'dead' AND finished_at < ${iso(before.dead)})
                RETURNING id`)

            return rows.length
        },

        getRun,

        async listDueRuns({ now, after = '', limit }) {
            const at = iso(now)
            const unsent = sql`(status = 'queued' AND dispatch_uncertain = 0)`
            const open = (suffix: string) => sql`EXISTS (SELECT 1 FROM job
                WHERE dedupe_key = 'run:' || run.id || ${suffix} AND ${jobOpenPredicate})`
            const rows = await db.all<{
                id: string
                orgId: string
                unsent: number
                dispatchAt: string | null
            }>(sql`
                SELECT id, org_id AS orgId, ${unsent} AS unsent, dispatch_at AS dispatchAt
                FROM run
                WHERE ${reconcilePredicate} AND id > ${after}
                    AND CASE WHEN ${unsent} THEN NOT ${open(':dispatch')}
                        ELSE (next_reconcile_at IS NULL OR next_reconcile_at <= ${at} OR timeout_at <= ${at})
                            AND NOT ${open(':reconcile')}
                    END
                ORDER BY id LIMIT ${limit}`)

            return rows.map((row) => ({
                runId: row.id,
                orgId: row.orgId,
                needs: row.unsent ? ('dispatch' as const) : ('reconcile' as const),
                dispatchAt: date(row.dispatchAt)
            }))
        },

        async listJobs(): Promise<JobRow[]> {
            return (await db.all<RawJob>(sql`SELECT ${jobColumns} FROM job`)).map(toJobRow)
        },

        close: () => driver.close()
    }
}
