// SPDX-License-Identifier: Apache-2.0
// RunStore on Postgres. Atomic groups are transactions; winners are decided by RETURNING; job claims use
// FOR UPDATE SKIP LOCKED so any number of workers can share the queue (.plan/10 §24.3).

import {
    type DispatchEvidence,
    type OrgScope,
    type RunPatch,
    readRunReleaseSnapshot,
    runReleaseSnapshotText
} from '@grantgate/core'
import { and, asc, eq, getColumns, inArray, type SQL, sql } from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { Pool } from 'pg'
import { isUuid } from './config-store.ts'
import { pgDeploymentRunsStand } from './deployment-runs.ts'
import { appendPgCallbackEvent, recordPgCallbackMismatch } from './pg-callback-event.ts'
import { commitPgCallbackResult, commitPgCallbackStart } from './pg-callback-result.ts'
import {
    lockMatchingProjectMember,
    pgProjectMemberCurrent,
    pgProjectRolesCurrent,
    readProjectRoleCheck
} from './pg-project-access.ts'
import { lockProjectRuns } from './pg-project-run-lock.ts'
import { pgApprovalDueAt, pgRoleExpiryMillis } from './pg-role-expiry.ts'
import { holdDispatchEvidence, isDispatchEvidence, isPgRunTarget } from './pg-run-dispatch.ts'
import {
    admissionSessionParameters,
    captureSessionAdmission,
    captureSessionJobs
} from './run-admission-session.ts'
import {
    approvalSessionParameters,
    lockPgApprovalSession,
    pgApprovalSessionCurrent
} from './run-approval-session.ts'
import { isPgWriteBusy } from './run-callback-result.ts'
import { counts, lastRunAllows, rerunBlocker, rerunStillAllows } from './run-decision.ts'
import { type HoldingRunRow, holdsOf, type TargetRunRow } from './run-holds.ts'
import { prepareReplayExpiry, replayExpiryCutoff } from './run-replay-expiry.ts'
import { approval, project, release, roleBinding, run, runEvent } from './schema/pg.ts'
import { authUser } from './schema/pg-auth.ts'
import { jobOpenPredicate, jobSpentPredicate, lockHoldingList, reconcilePredicate } from './schema/shared.ts'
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
    type RunAdmission,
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

export { lockProjectRuns } from './pg-project-run-lock.ts'

export type PgDb = NodePgDatabase & { $client: Pool }
export type Tx = Parameters<Parameters<PgDb['transaction']>[0]>[0]

const runColumns = {
    id: run.id,
    number: run.number,
    status: run.status,
    lockKey: run.lockKey,
    actorId: run.actorId,
    version: run.version
}

const dedupeSkip = sql`ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('pending', 'running') DO NOTHING`
const onConflict = (item: NewJob) =>
    item.onDuplicate === 'skip'
        ? dedupeSkip
        : item.onDuplicate === 'once'
          ? sql`ON CONFLICT (id) DO NOTHING`
          : sql``

interface RawJob {
    id: string
    org_id: string | null
    type: string
    status: string
    attempts: number
    max_attempts: number
    payload: unknown
    dedupe_key: string | null
    run_at: Date | string
    created_at: Date | string
    last_error: JobFailure | null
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
    payload: row.payload,
    dedupeKey: row.dedupe_key,
    // A raw query may hand timestamps back as text.
    runAt: new Date(row.run_at),
    createdAt: new Date(row.created_at),
    lastError: row.last_error
})

/** Jobs of these types only (a worker claims the types it has handlers for), or every type. */
const typeFilter = (types?: readonly string[]) =>
    types === undefined
        ? sql`true`
        : types.length === 0
          ? sql`false`
          : sql`type IN (${sql.join(
                types.map((type) => sql`${type}`),
                sql`, `
            )})`

/** The types that have a job waiting, found one at a time in the index of pending jobs. */
const waitingTypes = sql`
    (SELECT type FROM job WHERE status = 'pending' ORDER BY type LIMIT 1)
    UNION ALL
    SELECT above.type FROM asked CROSS JOIN LATERAL (
        SELECT type FROM job WHERE status = 'pending' AND job.type > asked.type ORDER BY type LIMIT 1) above`

/**
 * The ids to claim, as `chosen`: of what is due, the first `limit` by priority, then by how long due.
 *
 * Pending jobs and lapsed ones are read apart, each from an index of its own. `FOR UPDATE` cannot stand on a
 * UNION, so each part locks what it reads, and the best of both are taken. Pending jobs are read a queue at a
 * time, the jobs of one type at one priority, so that a claim reads neither other types nor what is due later,
 * however much of it there is. What a part locks and does not take is free again as the claim commits, and a
 * worker claiming at that instant passes over it.
 */
const dueJobs = (limit: number, now: Date, types: readonly string[] | undefined) => sql`
    WITH RECURSIVE asked (type) AS (
        ${types === undefined ? waitingTypes : sql`SELECT unnest(${sql.param([...new Set(types)])}::text[])`}
    ), queue (type, priority) AS (
        SELECT asked.type, highest.priority FROM asked CROSS JOIN LATERAL (
            SELECT priority FROM job WHERE status = 'pending' AND job.type = asked.type
            ORDER BY priority DESC NULLS LAST LIMIT 1) highest
        UNION ALL
        SELECT queue.type, below.priority FROM queue CROSS JOIN LATERAL (
            SELECT priority FROM job
            WHERE status = 'pending' AND job.type = queue.type AND job.priority < queue.priority
            ORDER BY priority DESC NULLS LAST LIMIT 1) below
    ), pending AS MATERIALIZED (
        SELECT due.* FROM queue CROSS JOIN LATERAL (
            SELECT id, priority, run_at FROM job
            WHERE status = 'pending' AND job.type = queue.type AND job.priority = queue.priority
              AND run_at <= ${now}::timestamptz AND attempts < max_attempts
            ORDER BY run_at LIMIT ${limit} FOR UPDATE SKIP LOCKED) due
    ), lapsed AS MATERIALIZED (
        SELECT id, priority, run_at FROM job
        WHERE status = 'running' AND locked_until < ${now}::timestamptz AND attempts < max_attempts
          AND ${typeFilter(types)}
        ORDER BY priority DESC, run_at LIMIT ${limit} FOR UPDATE SKIP LOCKED
    ), chosen AS MATERIALIZED (
        SELECT id FROM (SELECT * FROM pending UNION ALL SELECT * FROM lapsed) both_kinds
        ORDER BY priority DESC, run_at LIMIT ${limit}
    )`

/** The job is still running under this claim: this worker, this attempt. */
const heldBy = (claim: JobClaim) =>
    sql`id = ${claim.id}::uuid AND status = 'running' AND locked_by = ${claim.worker} AND attempts = ${claim.attempts}`

/** Inserts one job. Conflicts abort the transaction unless the job asks to skip a dedupe duplicate. */
export async function insertJob(tx: Tx, item: NewJob): Promise<number> {
    const result = await tx.execute<Record<string, unknown>>(sql`
        INSERT INTO job (id, org_id, type, payload, status, priority, run_at, max_attempts, dedupe_key, created_at, updated_at)
        VALUES (${item.id}::uuid, ${item.orgId}::uuid, ${item.type}, ${JSON.stringify(item.payload)}::jsonb, 'pending',
                ${item.priority ?? 0}, ${item.runAt}::timestamptz, ${item.maxAttempts ?? 5}, ${item.dedupeKey ?? null},
                ${item.runAt}::timestamptz, ${item.runAt}::timestamptz)
        ${onConflict(item)}`)

    return result.rowCount ?? 0
}

/** The run columns a patch sets; undefined fields are left alone. */
function patchColumns(patch: RunPatch = {}): Partial<typeof run.$inferInsert> {
    const expiresAt = patch.callbackTokenExpiresAt
    return Object.fromEntries(
        Object.entries({
            externalRef: patch.externalRef,
            executorState: patch.executorState,
            dispatchUncertain: patch.dispatchUncertain,
            callbackTokenHash: patch.callbackTokenHash,
            callbackTokenExpiresAt:
                expiresAt == null ? expiresAt : new Date(Date.prototype.getTime.call(expiresAt)),
            result: patch.result,
            startedAt: patch.startedAt,
            finishedAt: patch.finishedAt,
            timeoutAt: patch.timeoutAt,
            nextReconcileAt: patch.nextReconcileAt
        }).filter(([, value]) => value !== undefined)
    )
}

/** Inserts the event with the run's org, or nothing when the run does not exist. */
async function insertEvent(tx: Tx, runId: string, event: NewRunEvent, now: Date): Promise<number> {
    const result = await tx.execute<Record<string, unknown>>(sql`
        INSERT INTO run_event (org_id, run_id, type, from_status, to_status, payload, actor, created_at)
        SELECT org_id, id, ${event.type}, ${event.fromStatus ?? null}, ${event.toStatus ?? null},
               ${JSON.stringify(event.payload ?? {})}::jsonb, ${event.actor}, ${now}::timestamptz
        FROM run WHERE id = ${runId}::uuid`)

    return result.rowCount ?? 0
}

export const sameRunTarget = (
    input: Pick<NewRun, 'orgId' | 'projectId' | 'releaseId' | 'actionId' | 'environmentId'>,
    admission: Pick<RunAdmission, 'releaseRevision'>
) =>
    sql`org_id = ${input.orgId}::uuid AND project_id = ${input.projectId}::uuid
        AND release_id = ${input.releaseId}::uuid AND release_revision = ${admission.releaseRevision}
        AND action_id = ${input.actionId} AND environment_id IS NOT DISTINCT FROM ${input.environmentId}::text`

const conflictingRunLock = (input: Pick<NewRun, 'lockKey' | 'envKey' | 'envExclusive'>) => sql`
    (${input.lockKey}::text IS NOT NULL AND lock_key = ${input.lockKey})
    OR (${input.envKey}::text IS NOT NULL AND env_key = ${input.envKey} AND (env_exclusive OR ${input.envExclusive}))`

// A single database-clock sample for both bounds. Flooring preserves exact integer millisecond bounds.
export const clockMillis = (instant: SQL) =>
    sql`floor(extract(epoch FROM ${instant}) * 1000)::double precision`
const databaseClock = clockMillis(sql`pg_catalog.clock_timestamp()`)
export const windowAt = (window: { from: number; until: number }, millis: SQL) =>
    sql`${millis} >= ${window.from} AND ${millis} < ${window.until}`
const withinTimeWindow = (window: { from: number; until: number }) => sql`
    (SELECT ${windowAt(window, sql`instant`)}
     FROM (SELECT ${databaseClock} AS instant OFFSET 0) AS sampled)`
const sessionChanged = new Error('Session changed during the admission write')
const windowClosed = new Error('Run admission time window closed during the write')
const accessChanged = new Error('Project access changed during the admission write')

const rerunAllowed = (input: NewRun, admission: NonNullable<NewRun['admission']>) => {
    const sameTarget = sameRunTarget(input, admission)

    if (admission.rerun === 'never_after_success') {
        return sql`NOT EXISTS (SELECT 1 FROM run WHERE ${sameTarget} AND status = 'succeeded')`
    }

    return admission.rerun === 'after_failure' ? lastRunAllows(sameTarget) : sql`true`
}

/** The run is of the judged target, and the rerun rule still allows it. */
const judgedRun = (evidence: DispatchEvidence, runId: string) => {
    const sameTarget = sameRunTarget(evidence, evidence)
    return sql`${sameTarget} AND ${rerunStillAllows(evidence.rerun, sql`${runId}::uuid`, sameTarget)}`
}

/**
 * The time an expiry records on `run`: `at`, or the run's creation or last update when that is later. An
 * imported time from year 10000 on, or infinity, is left out: it could not be read back.
 */
export const expiryTime = (at: SQL) => {
    const usable = (column: SQL) =>
        sql`CASE WHEN ${column} < timestamptz '10000-01-01 00:00:00+00' THEN ${column} END`
    return sql`GREATEST(${at}, ${usable(sql`run.created_at`)}, ${usable(sql`run.updated_at`)})`
}

/** Request-side expiry waits for locks; the global sweep lets another replica finish the rows it locked. */
export async function expireApprovals(
    tx: Tx,
    now: Date | null,
    selection: SQL,
    reason: 'approval_expired' | 'config_changed' = 'approval_expired',
    limit?: number,
    guardedRun?: { id: string; version: number },
    /** Told the runs this expired. */
    expiredIds?: (ids: string[]) => void
): Promise<number> {
    const pick = limit === undefined ? sql`FOR UPDATE` : sql`LIMIT ${limit} FOR UPDATE SKIP LOCKED`
    // Read a single wall-clock sample during execution, not before waiting for a table lock.
    const sampled =
        now === null
            ? sql`sampled AS MATERIALIZED (SELECT date_trunc('milliseconds', clock_timestamp()) AS at),`
            : sql``
    const at = now === null ? sql`(SELECT at FROM sampled)` : sql`${now.toISOString()}::timestamptz`
    // Never move the run back in time, across clock skew or a wait behind an approval.
    const finished = expiryTime(at)
    const due = reason === 'approval_expired' ? sql`AND expires_at <= ${at}` : sql``
    const result = await tx.execute<{
        expired: number
        recorded: number
        event_id: string | null
        ids: string[]
    }>(sql`
        WITH ${sampled} due AS (
            SELECT id FROM run WHERE status = 'awaiting_approval' ${due}
                AND (${selection}) ORDER BY expires_at, id ${pick}
        ), expired AS (
            UPDATE run SET status = 'expired', finished_at = ${finished}, updated_at = ${finished},
                           version = run.version + 1
            FROM due WHERE run.id = due.id AND run.status = 'awaiting_approval'
            RETURNING run.org_id, run.id, run.finished_at
        ), events AS (
        INSERT INTO run_event (org_id, run_id, type, from_status, to_status, payload, actor, created_at)
        SELECT org_id, id, 'status_changed', 'awaiting_approval', 'expired',
               ${JSON.stringify({ reason })}::jsonb, 'system', finished_at FROM expired
        RETURNING id)
        SELECT (SELECT count(*)::integer FROM expired) AS expired,
               (SELECT count(*)::integer FROM events) AS recorded,
               (SELECT min(id)::text FROM events) AS event_id,
               ARRAY(SELECT id::text FROM expired) AS ids`)
    const { expired, recorded, event_id } = result.rows[0] ?? { expired: 0, recorded: 0, event_id: null }
    expiredIds?.(result.rows[0]?.ids ?? [])
    if (guardedRun && (expired !== recorded || expired > 1))
        throw new Error('Approval expiry event was not recorded')
    if (guardedRun && expired === 1) {
        const check = await tx.execute<{ recorded: boolean }>(sql`
            SELECT EXISTS (SELECT 1 FROM run JOIN run_event AS event ON event.run_id = run.id
                AND event.org_id = run.org_id AND event.id = ${event_id}::bigint
                AND event.type = 'status_changed' AND event.from_status = 'awaiting_approval'
                AND event.to_status = 'expired' AND event.actor = 'system' AND event.created_at = run.finished_at
                AND event.payload = ${JSON.stringify({ reason })}::jsonb
                WHERE run.id = ${guardedRun.id}::uuid AND run.status = 'expired'
                    AND run.version = ${guardedRun.version} + 1 AND run.finished_at = run.updated_at) AS recorded`)
        if (check.rows[0]?.recorded !== true)
            throw new Error('Approval expiry status or event was not retained')
    }
    return recorded
}

export function createPgStore(db: PgDb): GuardedCallbackResultStore & RunStore {
    // Ids are uuid columns here; anything else is not found, as on SQLite and D1.
    const getRun = async (id: string) =>
        isUuid(id)
            ? ((await db.select(runColumns).from(run).where(eq(run.id, id)).limit(1))[0] as
                  | RunRow
                  | undefined)
            : undefined

    async function readGuardedDuplicate(
        tx: Tx,
        input: NewRun,
        reportCollision: boolean
    ): Promise<CreateRunResult | undefined> {
        const [row] = await tx.execute<RunRow & { request_hash: string | null; matches_key: boolean }>(
            sql`
            SELECT id, number, status, lock_key AS "lockKey", actor_id AS "actorId", version,
                request_hash, idempotency_key IS NOT DISTINCT FROM ${input.idempotencyKey ?? null}::text AS matches_key
            FROM run WHERE org_id = ${input.orgId}::uuid AND project_id = ${input.projectId}::uuid
                AND actor_id = ${input.actorId}
                AND (id = ${input.id}::uuid OR idempotency_key = ${input.idempotencyKey ?? null})
            ORDER BY CASE WHEN id = ${input.id}::uuid THEN 0 ELSE 1 END LIMIT 1`,
            'objects'
        )
        if (row) {
            const { request_hash, matches_key, ...existing } = row
            return {
                created: false,
                reason: 'duplicate',
                existing,
                ...(input.idempotencyKey != null && matches_key ? { requestHash: request_hash } : {})
            }
        }
        if (!reportCollision) return undefined
        const [collision] = await tx.execute<{ found: boolean }>(
            sql`
            SELECT EXISTS (SELECT 1 FROM run WHERE id = ${input.id}::uuid
                OR (org_id = ${input.orgId}::uuid AND idempotency_key = ${input.idempotencyKey ?? null})) AS found`,
            'objects'
        )
        if (collision?.found) return { created: false, reason: 'key_conflict' }
        return undefined
    }

    /** Why a run was not inserted, or undefined when the cause is gone and the insert should be retried. */
    async function explain(
        input: NewRun,
        conflict:
            | false
            | 'stale'
            | 'deployments_changed'
            | 'access_changed'
            | 'outside_window'
            | 'revision_busy'
            | 'access_busy'
            | 'session_changed',
        tx?: Tx
    ): Promise<CreateRunResult | undefined> {
        if (conflict === 'access_changed' || conflict === 'session_changed')
            return { created: false, reason: conflict }
        // A replay still holds its own lock, and must get its run back before any conflict is reported.
        if (input.admission?.session && !tx) return { created: false, reason: conflict || 'session_changed' }
        const sameId = tx ? undefined : await getRun(input.id)
        if (tx) {
            const replay = await readGuardedDuplicate(tx, input, true)
            if (replay) return replay
        }
        const existing =
            !tx &&
            input.idempotencyKey &&
            (await findRunRequest({ orgId: input.orgId }, input.idempotencyKey))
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

        if (conflict) return { created: false, reason: conflict }

        // A closed window comes before the lock and the rerun rule: it kept the write from expiring an overdue
        // approval, so the caller has to judge again what holds the run back.
        const window = input.admission?.timeWindow
        if (window) {
            const clock = await (tx ?? db).execute<{ now: number }>(sql`SELECT (${databaseClock}) AS now`)
            const now = clock.rows[0]?.now
            if (typeof now !== 'number' || now < window.from || now >= window.until)
                return { created: false, reason: 'outside_window' }
        }

        const holders = await (tx ?? db).execute<RunRow>(sql`
            SELECT id, number, status, lock_key AS "lockKey", actor_id AS "actorId", version FROM run
            WHERE status IN (${lockHoldingList})
              AND (${conflictingRunLock(input)})
              AND ${tx ? sql`org_id = ${input.orgId}::uuid AND project_id = ${input.projectId}::uuid` : sql`true`}
            LIMIT 1`)

        if (holders.rows[0]) return { created: false, reason: 'locked', holder: holders.rows[0] }
        if (tx) {
            const blocked = await tx.execute<{ found: boolean }>(sql`
                SELECT EXISTS (SELECT 1 FROM run WHERE status IN (${lockHoldingList})
                    AND (${conflictingRunLock(input)})) AS found`)
            if (blocked.rows[0]?.found) return { created: false, reason: 'lock_conflict' }
        }
        if (input.admission) {
            const state = await (tx ?? db).execute<{ allowed: boolean }>(
                sql`SELECT (${rerunAllowed(input, input.admission)}) AS allowed`
            )
            const { rerun } = input.admission
            if (!state.rows[0]?.allowed && rerun !== 'always') {
                const blocking = await (tx ?? db).execute<RunRow>(
                    rerunBlocker(rerun, sameRunTarget(input, input.admission))
                )
                const blocker = blocking.rows[0]
                // Gone since: the insert is tried again.
                return blocker && { created: false, reason: 'rerun', blocker }
            }
        }
        return undefined
    }

    const findRunHolds: RunStore['findRunHolds'] = async (query) => {
        // An overdue approval holds nothing: the write expires it first.
        const live = sql`NOT (status = 'awaiting_approval' AND expires_at IS NOT NULL
            AND expires_at <= ${query.now.toISOString()}::timestamptz)`
        const lock = await db.execute<RunRow>(sql`
            SELECT id, number, status FROM run
            WHERE org_id = ${query.orgId}::uuid AND project_id = ${query.projectId}::uuid
              AND status IN (${lockHoldingList}) AND (${conflictingRunLock(query)}) AND ${live}
            LIMIT 1`)
        const rerun =
            query.rerun === 'always'
                ? undefined
                : await db.execute<RunRow>(
                      rerunBlocker(query.rerun, sql`${sameRunTarget(query, query)} AND ${live}`)
                  )
        const held = (row: RunRow | undefined) =>
            row ? { id: row.id, number: row.number, status: row.status } : null

        return { lock: held(lock.rows[0]), rerun: held(rerun?.rows[0]) }
    }

    const findReleaseHolds: RunStore['findReleaseHolds'] = async (query) => {
        const { targets } = query
        if (!targets.length) return []
        const live = sql`NOT (status = 'awaiting_approval' AND expires_at IS NOT NULL
            AND expires_at <= ${query.now.toISOString()}::timestamptz)`
        const inProject = sql`org_id = ${query.orgId}::uuid AND project_id = ${query.projectId}::uuid`
        const keys = (name: 'lockKey' | 'envKey') => [
            ...new Set(targets.flatMap((target) => target[name] ?? []))
        ]
        const holders = await db.execute<HoldingRunRow & Record<string, unknown>>(sql`
            SELECT id, number, status, lock_key AS "lockKey", env_key AS "envKey",
                env_exclusive AS "envExclusive"
            FROM run
            WHERE ${inProject} AND status IN (${lockHoldingList})
              AND (${inArray(sql`lock_key`, keys('lockKey'))} OR ${inArray(sql`env_key`, keys('envKey'))})
              AND ${live}
            ORDER BY number`)
        const runs = targets.every(({ rerun }) => rerun === 'always')
            ? undefined
            : await db.execute<TargetRunRow & Record<string, unknown>>(sql`
                SELECT id, number, status, action_id AS "actionId", environment_id AS "environmentId",
                    (${counts}) AS counted
                FROM run
                WHERE ${inProject} AND release_id = ${query.releaseId}::uuid
                  AND release_revision = ${query.releaseRevision} AND ${live}`)

        return holdsOf(targets, holders.rows, runs?.rows ?? [])
    }

    const findRunRequest: RunStore['findRunRequest'] = async ({ orgId }, key, target) => {
        if (!isUuid(orgId) || (target && ![target.projectId, target.releaseId].every(isUuid)))
            return undefined
        const access = target?.access
        if (access && (!isUuid(access.userId) || !Number.isFinite(access.at.getTime()))) return undefined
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
                        AND ${pgRoleExpiryMillis(roleBinding.expiresAt)} IS NOT DISTINCT FROM ${expiry?.getTime() ?? null})`
                  })
                : []
        const [row] = await db
            .select({
                ...runColumns,
                requestHash: run.requestHash,
                approvalDueAt: pgApprovalDueAt(run.expiresAt)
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
                    access && pgProjectMemberCurrent(orgId, access),
                    access &&
                        pgProjectRolesCurrent(
                            { orgId, projectId: target.projectId },
                            access,
                            sql`${access.at.toISOString()}::timestamptz`
                        ),
                    ...matchingExpiries,
                    session &&
                        access &&
                        pgApprovalSessionCurrent(session, sql`${access.at.toISOString()}::timestamptz`, false)
                )
            )
            .limit(1)
        if (!row) return undefined
        const { requestHash, approvalDueAt, ...existing } = row
        return { requestHash, run: existing as RunRow, ...(target && { approvalDueAt }) }
    }

    return {
        async databaseTime() {
            const clock = await db.execute<{ now: number }>(sql`SELECT (${databaseClock}) AS now`)
            return databaseDate(clock.rows[0]?.now)
        },
        commitCallbackResult: (input) => commitPgCallbackResult(db, input),
        commitCallbackStart: (input) => commitPgCallbackStart(db, input),
        appendCallbackEvent: (input) => appendPgCallbackEvent(db, input, insertJob),
        recordCallbackMismatch: (input) => recordPgCallbackMismatch(db, input),
        async expireDueApprovals(now, limit) {
            if (!Number.isSafeInteger(limit) || limit < 1) return []
            let expired: string[] = []
            // A concurrent sweep can commit after this statement takes its snapshot but before it
            // locks a candidate. Read committed skips the now-expired row instead of aborting the batch.
            await db.transaction(
                (tx) =>
                    expireApprovals(tx, now, sql`true`, 'approval_expired', limit, undefined, (ids) => {
                        expired = ids
                    }),
                { isolationLevel: 'read committed' }
            )
            return expired
        },
        async expireRunApproval({ orgId }, id, now) {
            if (!isUuid(orgId) || !isUuid(id)) return false
            const cutoff = now === null ? null : new Date(now)
            return (
                (await db.transaction(
                    async (tx) => {
                        // Publish and other project writers lock the project before the run.
                        // Hold its ownership through expiry, including when a concurrent transfer wins the lock.
                        const previous = await tx.execute<{ timeout: string }>(sql`
                            SELECT current_setting('lock_timeout') AS timeout`)
                        await tx.execute(sql`
                            SELECT set_config('lock_timeout', LEAST(COALESCE(NULLIF(setting::integer, 0), 250), 250)::text, true)
                            FROM pg_settings WHERE name = 'lock_timeout'`)
                        const owner = await tx.execute<{ project_id: string }>(sql`
                            SELECT owner.id AS project_id FROM project AS owner INNER JOIN run AS subject
                                ON owner.id = subject.project_id AND owner.org_id = subject.org_id
                            WHERE subject.id = ${id}::uuid AND subject.org_id = ${orgId}::uuid
                                AND subject.status = 'awaiting_approval' AND subject.expires_at IS NOT NULL
                                ${cutoff === null ? sql`` : sql`AND subject.expires_at <= ${cutoff}::timestamptz`}
                            FOR SHARE OF owner`)
                        await tx.execute(
                            sql`SELECT set_config('lock_timeout', ${previous.rows[0]?.timeout ?? '0'}, true)`
                        )
                        const projectId = owner.rows[0]?.project_id
                        if (!projectId) return 0
                        const scope = sql`org_id = ${orgId}::uuid AND id = ${id}::uuid
                            AND project_id = ${projectId}::uuid`
                        if (cutoff === null) {
                            // Lock first: a request that waits must compare against the clock after the wait.
                            const pending = await tx.execute<{ id: string }>(sql`
                                SELECT id FROM run WHERE ${scope} AND status = 'awaiting_approval'
                                  AND expires_at IS NOT NULL FOR UPDATE`)
                            if (!pending.rows.length) return 0
                        }
                        return expireApprovals(tx, cutoff, scope)
                    },
                    { isolationLevel: 'read committed' }
                )) === 1
            )
        },
        async expireRunApprovalForReplay(scope, evidence, cutoff = null) {
            const dueAt = replayExpiryCutoff(cutoff)
            if (dueAt === undefined) return false
            const input = prepareReplayExpiry(scope, evidence)
            if (!input) return false
            const {
                orgId,
                runId,
                runVersion,
                projectId,
                releaseId,
                requestKey,
                requestHash,
                actorId,
                access,
                session
            } = input
            const identity = sql`id = ${runId}::uuid AND org_id = ${orgId}::uuid AND project_id = ${projectId}::uuid
                AND release_id = ${releaseId}::uuid AND idempotency_key = ${requestKey}
                AND request_hash = ${requestHash} AND actor_id = ${actorId} AND source = 'web'`
            try {
                return await db.transaction(
                    async (tx) => {
                        await tx.execute(sql`
                        SELECT set_config(name, LEAST(COALESCE(NULLIF(setting::integer, 0), cap), cap)::text, true)
                        FROM pg_settings INNER JOIN (VALUES ('lock_timeout', 250), ('statement_timeout', 2000))
                            AS limits(parameter, cap) ON parameter = name`)
                        await lockProjectRuns(tx, projectId.toLowerCase())
                        const owner = await tx.execute<{ id: string }>(sql`
                        SELECT id FROM project WHERE id = ${projectId}::uuid AND org_id = ${orgId}::uuid
                        FOR SHARE`)
                        if (!owner.rows.length) return false
                        const pending = await tx.execute<{ version: number }>(sql`
                        SELECT version FROM run WHERE ${identity} AND version = ${runVersion} AND status = 'awaiting_approval'
                            AND expires_at IS NOT NULL
                            AND created_at >= timestamptz '0001-01-01 00:00:00+00'
                            AND created_at < timestamptz '10000-01-01 00:00:00+00'
                            AND updated_at >= timestamptz '0001-01-01 00:00:00+00'
                            AND updated_at < timestamptz '10000-01-01 00:00:00+00' FOR UPDATE`)
                        const original = pending.rows[0]
                        if (!original) return false
                        const target = await tx.execute<{ id: string }>(sql`
                        SELECT id FROM release WHERE id = ${releaseId}::uuid AND org_id = ${orgId}::uuid
                            AND project_id = ${projectId}::uuid FOR SHARE`)
                        if (!target.rows.length || (await lockPgApprovalSession(tx, session)) !== 'locked')
                            return false
                        if ((await lockMatchingProjectMember(tx, orgId, access)) !== 'matching') return false
                        const instant = sql`sampled.instant`
                        const valid = sql`${pgApprovalSessionCurrent(session, instant)}
                        AND ${pgProjectRolesCurrent(input, access, instant, input.qualifyingRoles)}
                        AND ${pgProjectMemberCurrent(orgId, access)}`
                        const current = sql`(SELECT ${valid} FROM
                        (SELECT pg_catalog.clock_timestamp() AS instant OFFSET 0) AS sampled)`
                        const expired = await expireApprovals(
                            tx,
                            dueAt,
                            sql`${identity} AND ${current}`,
                            'approval_expired',
                            undefined,
                            { id: runId, version: original.version }
                        )
                        if (expired === 0) return false
                        const checked = await tx.execute<{ current: boolean }>(
                            sql`SELECT ${current} AND EXISTS (SELECT 1 FROM project AS owner JOIN release AS target
                                ON target.project_id = owner.id AND target.org_id = owner.org_id
                                WHERE owner.id = ${projectId}::uuid AND owner.org_id = ${orgId}::uuid
                                  AND target.id = ${releaseId}::uuid)
                                AND EXISTS (SELECT 1 FROM run WHERE ${identity} AND status = 'expired') AS current`
                        )
                        if (expired !== 1 || checked.rows[0]?.current !== true)
                            throw new Error('Replay access changed before committing approval expiry')
                        return true
                    },
                    { isolationLevel: 'read committed' }
                )
            } catch {
                throw new Error('Could not confirm replay approval expiry. Retry the original request.')
            }
        },
        findRunHolds,
        findReleaseHolds,
        findRunRequest,
        async getRunAdmission({ orgId }, id) {
            if (!isUuid(orgId) || !isUuid(id)) return undefined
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
                .where(
                    and(
                        eq(run.orgId, orgId),
                        eq(run.id, id),
                        sql`EXISTS (SELECT 1 FROM project WHERE project.id = ${run.projectId}
                        AND project.org_id = ${run.orgId})`
                    )
                )
                .limit(1)
            if (!row?.configRevisionId || row.releaseRevision === null || !isAdmissionInputMap(row.inputs))
                return undefined
            // PostgreSQL permits timestamps (such as infinity) that cannot become usable JS dates.
            if (
                [row.expiresAt, row.queuedAt, row.dispatchAt].some(
                    (value) =>
                        value !== null && (!(value instanceof Date) || !Number.isFinite(value.getTime()))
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
                inputs: row.inputs
            }
        },
        async getRunApprovalDecision({ orgId }, runId, approverId) {
            if (![orgId, runId, approverId].every(isUuid)) return undefined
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
                email: sql<string | null>`CASE WHEN ${authUser.emailVerified} THEN ${authUser.email} END`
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
            const a = input.admission
            if (!isTimeWindow(a?.timeWindow)) throw new Error(TIME_WINDOW_ERROR)
            const session = admissionSessionParameters(input)
            if (session === null) return { created: false, reason: 'session_changed' }
            const jobs = session ? captureSessionJobs(proposedJobs) : proposedJobs
            // Written out before any wait, as the rest of what was admitted is.
            const kept = a?.releaseSnapshot ? runReleaseSnapshotText(a.releaseSnapshot) : null
            const readAdmissionClock = async (tx: Tx) => {
                const bounds = a?.timeWindow
                const checked = await tx.execute<{
                    roles_ok: boolean
                    window_ok: boolean
                    session_ok: boolean
                }>(sql`
                    SELECT (${session && a ? pgProjectRolesCurrent(input, a.projectAccess, sql`sample.instant`) : sql`true`}) AS roles_ok,
                        ${bounds ? windowAt(bounds, clockMillis(sql`sample.instant`)) : sql`true`} AS window_ok,
                        ${session ? pgApprovalSessionCurrent(session, sql`sample.instant`) : sql`true`} AS session_ok
                    FROM (SELECT pg_catalog.clock_timestamp() AS instant OFFSET 0) AS sample`)
                const reading = checked.rows[0]
                if (!reading) throw new Error('Could not sample the run admission clock')
                return reading
            }
            const expired: string[] = []
            const answer = (result: CreateRunResult) => (expired.length > 0 ? { ...result, expired } : result)

            for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt += 1) {
                // Counted only once the transaction that expired them has committed.
                let expiring: string[] = []
                const created = await db
                    .transaction(
                        async (tx) => {
                            // Serialize run creation per project: run numbers never collide and the environment check
                            // below cannot be raced. Projects create a few runs a minute, so this costs nothing.
                            if (session) {
                                await tx.execute(sql`
                                    SELECT set_config(name, LEAST(COALESCE(NULLIF(setting::integer, 0), cap), cap)::text, true)
                                    FROM pg_settings INNER JOIN (VALUES ('lock_timeout', 250), ('statement_timeout', 2000))
                                        AS limits(parameter, cap) ON parameter = name`)
                            }
                            await lockProjectRuns(tx, input.projectId)

                            let rolesCurrent: ((at: Date) => boolean) | undefined
                            if (a) {
                                // Hold both rows until the run commits. A publish or release write either goes first
                                // and makes this stale, or sees this run after admission has committed.
                                const project = await tx.execute<{ current: boolean }>(sql`
                            SELECT published_revision_id IS NOT DISTINCT FROM ${a.configRevisionId}::uuid
                                AND archived_at IS NULL AS current FROM project
                            WHERE id = ${input.projectId}::uuid AND org_id = ${input.orgId}::uuid FOR SHARE`)

                                if (session) {
                                    const locked = await lockPgApprovalSession(tx, session)
                                    if (locked === 'busy') return 'access_busy' as const
                                    if (locked !== 'locked' || !(await readAdmissionClock(tx)).session_ok)
                                        return 'session_changed' as const
                                }
                                const { userId, orgRole, verifiedEmail, roles } = a.projectAccess
                                const access = { userId, orgRole, verifiedEmail, roles: [...roles] }
                                const membership = await lockMatchingProjectMember(tx, input.orgId, access)
                                if (membership === 'busy') return 'access_busy' as const
                                if (membership !== 'matching') return 'access_changed' as const
                                if (session) {
                                    if (!project.rows[0]) return 'stale' as const
                                    const replay = await readGuardedDuplicate(tx, input, false)
                                    const read = await readAdmissionClock(tx)
                                    if (!read.session_ok) throw sessionChanged
                                    if (!read.roles_ok) throw accessChanged
                                    if (replay) return replay
                                }
                                const release = await tx.execute<{ id: string }>(sql`
                            SELECT id FROM release WHERE id = ${input.releaseId}::uuid AND org_id = ${input.orgId}::uuid
                            AND project_id = ${input.projectId}::uuid AND revision = ${a.releaseRevision}
                            AND row_version = ${a.releaseRowVersion} FOR SHARE`)
                                let revisionMatches = true
                                let revisionBusy = false
                                if (
                                    project.rows[0]?.current &&
                                    release.rows.length &&
                                    a.configDocumentHash !== undefined
                                ) {
                                    // Do not add a wait on the revision to this already-evaluated request.
                                    try {
                                        revisionMatches = await tx.transaction(async (lock) => {
                                            const previous = await lock.execute<{ timeout: string }>(sql`
                                                SELECT current_setting('lock_timeout') AS timeout`)
                                            const timeout = previous.rows[0]?.timeout ?? '0'
                                            await lock.execute(sql`SET LOCAL lock_timeout = '1ms'`)
                                            await lock.execute(
                                                sql`LOCK TABLE config_revision IN ROW SHARE MODE NOWAIT`
                                            )
                                            const revision = await lock.execute<{ id: string }>(sql`
                                                SELECT id FROM config_revision WHERE id = ${a.configRevisionId}::uuid
                                                    AND org_id = ${input.orgId}::uuid AND project_id = ${input.projectId}::uuid
                                                    AND status = 'published' AND document_hash = ${a.configDocumentHash} FOR SHARE NOWAIT`)
                                            await lock.execute(
                                                sql`SELECT set_config('lock_timeout', ${timeout}, true)`
                                            )
                                            return revision.rows.length > 0
                                        })
                                    } catch (error) {
                                        if (
                                            error instanceof Error &&
                                            (error.cause as { code?: string } | undefined)?.code === '55P03'
                                        )
                                            revisionBusy = true
                                        else throw error
                                    }
                                }
                                // The project lock keeps bindings stable; time can still change their effective set.
                                let checkedAt: Date | undefined
                                if (session) {
                                    const current = await readAdmissionClock(tx)
                                    if (!current.session_ok) throw sessionChanged
                                    if (!current.roles_ok) throw accessChanged
                                } else {
                                    rolesCurrent = await readProjectRoleCheck(tx, input, access)
                                    checkedAt = a.clock.now()
                                    if (!rolesCurrent(checkedAt)) return 'access_changed' as const
                                }
                                if (revisionBusy) return 'revision_busy' as const
                                if (!project.rows[0]?.current || !release.rows.length || !revisionMatches)
                                    return 'stale' as const
                                // Every claim takes the project's run lock too, which this write holds.
                                if (a.deploymentRuns) {
                                    const query = {
                                        orgId: input.orgId,
                                        projectId: input.projectId,
                                        releaseIds: [input.releaseId],
                                        exceptRunId: input.id
                                    }
                                    const read = await tx.execute<{ stands: boolean }>(
                                        sql`SELECT ${pgDeploymentRunsStand(query, a.deploymentRuns)} AS stands`
                                    )
                                    if (!read.rows[0]?.stands) return 'deployments_changed' as const
                                }
                                // Overdue approvals in the way expire with the write. A session or windowed one
                                // judges their deadline by the database's clock, and only while its window is
                                // open. Whatever ends in session_changed, access_changed or a session write's
                                // outside_window throws, which rolls this back.
                                await expireApprovals(
                                    tx,
                                    a.timeWindow ? null : (checkedAt ?? null),
                                    sql`org_id = ${input.orgId}::uuid AND project_id = ${input.projectId}::uuid
                                AND ((${conflictingRunLock(input)}) OR (${a.rerun === 'after_failure' ? sameRunTarget(input, a) : sql`false`}))
                                AND ${a.timeWindow ? withinTimeWindow(a.timeWindow) : sql`true`}`,
                                    'approval_expired',
                                    undefined,
                                    undefined,
                                    (ids) => {
                                        expiring = ids
                                    }
                                )
                            }

                            const inserted = await tx.execute<RunRow>(sql`
                        INSERT INTO run (id, org_id, project_id, number, action_id, release_id, environment_id, status,
                                         lock_key, env_key, env_exclusive, actor_id, source, idempotency_key,
                                         request_hash, config_revision_id, release_revision, release_snapshot, inputs,
                                         reason, approvals_required, expires_at, queued_at, dispatch_at, created_at,
                                         updated_at)
                        SELECT ${input.id}::uuid, ${input.orgId}::uuid, ${input.projectId}::uuid,
                               (SELECT COALESCE(MAX(number), 0) + 1 FROM run WHERE project_id = ${input.projectId}::uuid),
                               ${input.actionId}, ${input.releaseId}::uuid, ${input.environmentId}, ${input.status},
                               ${input.lockKey}, ${input.envKey}, ${input.envExclusive}, ${input.actorId}, ${input.source},
                               ${input.idempotencyKey ?? null}, ${a?.requestHash ?? null}, ${a?.configRevisionId ?? null}::uuid, ${a?.releaseRevision ?? null},
                               ${kept}::jsonb, ${a ? JSON.stringify(a.inputs) : null}::jsonb, ${a?.reason ?? null},
                               ${a?.approvalsRequired ?? 0},
                               ${a?.expiresAt ?? null}::timestamptz, ${a?.queuedAt ?? null}::timestamptz,
                               ${a?.dispatchAt ?? null}::timestamptz, ${input.now}::timestamptz, ${input.now}::timestamptz
                        WHERE ${a ? rerunAllowed(input, a) : sql`true`}
                          AND ${a?.timeWindow ? withinTimeWindow(a.timeWindow) : sql`true`}
                          AND ${session ? pgApprovalSessionCurrent(session) : sql`true`}
                          AND (${input.envKey}::text IS NULL OR NOT EXISTS (
                            SELECT 1 FROM run WHERE env_key = ${input.envKey} AND status IN (${lockHoldingList})
                              AND (env_exclusive OR ${input.envExclusive})))
                        ON CONFLICT DO NOTHING
                        RETURNING id, number, status, lock_key AS "lockKey", actor_id AS "actorId", version`)

                            const admitted = inserted.rows[0]
                            if (!admitted) {
                                if (session) {
                                    const conflict = await explain(input, false, tx)
                                    const read = await readAdmissionClock(tx)
                                    if (!read.session_ok) throw sessionChanged
                                    if (!read.roles_ok) throw accessChanged
                                    // The window closed since the expiry above: undo that too.
                                    if (conflict?.created === false && conflict.reason === 'outside_window')
                                        throw windowClosed
                                    return conflict ?? false
                                }
                                if (a && rolesCurrent && !rolesCurrent(a.clock.now())) throw accessChanged
                                return false
                            }

                            if (a)
                                await insertEvent(
                                    tx,
                                    input.id,
                                    { type: 'status_changed', toStatus: input.status, actor: input.actorId },
                                    input.now
                                )

                            for (const item of jobs) {
                                await insertJob(tx, item)
                            }

                            // A unique-index or job write can wait after the INSERT predicate was evaluated.
                            const reading =
                                a?.timeWindow || session ? await readAdmissionClock(tx) : undefined
                            if (reading && !reading.session_ok) throw sessionChanged
                            if (reading && !reading.roles_ok) throw accessChanged
                            if (a && rolesCurrent && !rolesCurrent(a.clock.now())) throw accessChanged
                            if (reading && !reading.window_ok) throw windowClosed

                            return { created: true as const, run: admitted }
                        },
                        { isolationLevel: 'read committed' }
                    )
                    .then((result) => {
                        expired.push(...expiring)
                        return result
                    })
                    .catch((error: unknown) => {
                        if (error === accessChanged) return 'access_changed' as const
                        if (error === windowClosed) return 'outside_window' as const
                        if (error === sessionChanged) return 'session_changed' as const
                        if (session && error instanceof Error) {
                            const code = (error.cause as { code?: string } | undefined)?.code
                            if (code === '55P03' || code === '57014') return 'access_busy' as const
                        }
                        throw error
                    })

                if (typeof created === 'object') return answer(created)
                if (session && created === false) continue
                const conflict = await explain(input, created)

                if (conflict) {
                    return answer(conflict)
                }
                // The lock holder finished between the insert and the lookup: try again.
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
            if (!isUuid(id) || (evidence && !isDispatchEvidence(evidence))) {
                return false
            }
            const matches = and(
                eq(run.id, id),
                inArray(run.status, [...from]),
                expectedVersion === undefined ? undefined : eq(run.version, expectedVersion)
            )

            // A new success changes what admission reads under the project lock; keeping one adds none.
            const newSuccess = to === 'succeeded' && from.some((status) => status !== 'succeeded')

            return db
                .transaction(
                    async (tx) => {
                        // Before any other statement of this transaction: it takes the locks in their order.
                        if (evidence && !(await holdDispatchEvidence(tx, evidence, id))) return false
                        let projectId: string | undefined
                        if (newSuccess) {
                            // Without a row lock: every holder of the project lock takes it before any row.
                            const [current] = await tx
                                .select({ projectId: run.projectId })
                                .from(run)
                                .where(matches)
                            if (!current) return false
                            projectId = current.projectId
                            // Wait, not try: the caller may hold a provider's answer that must be recorded.
                            await lockProjectRuns(tx, projectId)
                        }
                        const updated = await tx
                            .update(run)
                            .set({
                                ...patchColumns(patch),
                                status: to,
                                updatedAt: now,
                                version: sql`${run.version} + 1`
                            })
                            .where(
                                and(
                                    matches,
                                    // The lock is this project's: a run moved during the wait is not written.
                                    projectId === undefined ? undefined : eq(run.projectId, projectId),
                                    window ? withinTimeWindow(window) : undefined,
                                    evidence ? judgedRun(evidence, id) : undefined
                                )
                            )
                            .returning({ id: run.id })

                        // Losing the race (0 rows) means no side effects at all.
                        if (updated.length === 0) {
                            return false
                        }

                        for (const event of events) {
                            await insertEvent(tx, id, event, now)
                        }

                        for (const item of jobs) {
                            await insertJob(tx, item)
                        }

                        if (window) {
                            const checked = await tx.execute<{ allowed: boolean }>(sql`
                        SELECT ${withinTimeWindow(window)} AS allowed`)
                            if (checked.rows[0]?.allowed !== true) throw windowClosed
                        }
                        return true
                    },
                    // The UPDATE must see what committed while it waited for the project lock.
                    window || newSuccess || evidence ? { isolationLevel: 'read committed' } : undefined
                )
                .catch((error: unknown) => {
                    // Either way the transaction rolled back. A writer that holds a judged row is no verdict.
                    if (error === windowClosed || (evidence && isPgWriteBusy(error))) return false
                    throw error
                })
        },

        async enqueue(item: NewJob) {
            return db.transaction(async (tx) => (await insertJob(tx, { onDuplicate: 'skip', ...item })) === 1)
        },

        async hasOpenJob(scope: OrgScope, prefix: string) {
            if (!isUuid(scope.orgId)) {
                return false
            }

            // Read from the index of open jobs by dedupe key, which holds only those.
            const result = await db.execute<{ id: string }>(sql`
                SELECT id FROM job
                WHERE ${jobOpenPredicate} AND starts_with(dedupe_key, ${prefix})
                  AND org_id = ${scope.orgId}::uuid
                LIMIT 1`)

            return result.rows.length === 1
        },

        async claimJobs(
            worker: string,
            limit: number,
            now: Date,
            types?: readonly string[],
            ended?: (dead: JobRow[]) => void
        ) {
            const ofType = typeFilter(types)

            const { dead, claimed } = await db.transaction(async (tx) => {
                const dead = await tx.execute<RawJob>(sql`
                    UPDATE job SET status = 'dead', finished_at = ${now}::timestamptz, updated_at = ${now}::timestamptz,
                        last_error = CASE WHEN status = 'running' THEN ${JSON.stringify(LAPSED_JOB)}::jsonb
                                          ELSE last_error END
                    WHERE ${jobSpentPredicate} AND ${ofType}
                      AND (status = 'pending' OR (status = 'running' AND locked_until < ${now}::timestamptz))
                    RETURNING ${jobColumns}`)

                const result = await tx.execute<RawJob>(sql`
                    ${dueJobs(limit, now, types)}
                    UPDATE job SET status = 'running', locked_by = ${worker},
                                   locked_until = ${now}::timestamptz + make_interval(secs => ${LOCK_SECONDS}),
                                   attempts = attempts + 1, updated_at = ${now}::timestamptz
                    WHERE id IN (SELECT id FROM chosen)
                    RETURNING ${jobColumns}`)

                return { dead: dead.rows.map(toJobRow), claimed: result.rows.map(toJobRow) }
            })

            // Once it is committed: they are dead.
            if (dead.length > 0) ended?.(dead)

            return claimed
        },

        async completeJob(claim: JobClaim, now: Date) {
            if (!isUuid(claim.id)) {
                return false
            }

            const result = await db.execute<{ id: string }>(sql`
                UPDATE job SET status = 'succeeded', finished_at = ${now}::timestamptz, updated_at = ${now}::timestamptz,
                               locked_by = NULL, locked_until = NULL
                WHERE ${heldBy(claim)}
                RETURNING id`)

            return result.rows.length === 1
        },

        async failJob(claim: JobClaim, failure: JobFailure, retryAt: Date | null, now: Date) {
            if (!isUuid(claim.id)) {
                return false
            }

            const retries = retryAt ? sql`attempts < max_attempts` : sql`false`
            const result = await db.execute<{ id: string }>(sql`
                UPDATE job SET
                    status = CASE WHEN ${retries} THEN 'pending' ELSE 'dead' END,
                    finished_at = CASE WHEN ${retries} THEN NULL ELSE ${now}::timestamptz END,
                    run_at = COALESCE(${retryAt}::timestamptz, run_at),
                    last_error = ${JSON.stringify(failure)}::jsonb, updated_at = ${now}::timestamptz,
                    locked_by = NULL, locked_until = NULL
                WHERE ${heldBy(claim)}
                RETURNING id`)

            return result.rows.length === 1
        },

        async deferJob(claim: JobClaim, runAt: Date, now: Date) {
            if (!isUuid(claim.id)) {
                return false
            }

            const result = await db.execute<{ id: string }>(sql`
                UPDATE job SET status = 'pending', run_at = ${runAt}::timestamptz, attempts = attempts - 1,
                               locked_by = NULL, locked_until = NULL, updated_at = ${now}::timestamptz
                WHERE ${heldBy(claim)}
                RETURNING id`)

            return result.rows.length === 1
        },

        async amendJob(id: string, attempts: number, payload: unknown, now: Date) {
            if (!isUuid(id)) {
                return false
            }

            const result = await db.execute<{ id: string }>(sql`
                UPDATE job SET payload = ${JSON.stringify(payload)}::jsonb, updated_at = ${now}::timestamptz
                WHERE id = ${id}::uuid AND status = 'running' AND attempts = ${attempts}
                RETURNING id`)

            return result.rows.length === 1
        },

        async pruneJobs(before: { succeeded: Date; dead: Date }) {
            const result = await db.execute<{ id: string }>(sql`
                DELETE FROM job
                WHERE (status = 'succeeded' AND finished_at < ${before.succeeded}::timestamptz)
                   OR (status = 'dead' AND finished_at < ${before.dead}::timestamptz)
                RETURNING id`)

            return result.rows.length
        },

        getRun,

        async getDispatchState({ orgId }, query) {
            const { runId, projectId, releaseId, releaseRevision, rerun } = query
            if (![orgId, runId, projectId, releaseId].every(isUuid) || !isPgRunTarget(query)) return undefined
            const sameTarget = sameRunTarget({ ...query, orgId }, { releaseRevision })
            const result = await db.execute<{ archived: boolean; rerun_allowed: boolean }>(sql`
                SELECT archived_at IS NOT NULL AS archived,
                       (${rerunStillAllows(rerun, sql`${runId}::uuid`, sameTarget)}) AS rerun_allowed
                FROM project WHERE id = ${projectId}::uuid AND org_id = ${orgId}::uuid
                    AND EXISTS (SELECT 1 FROM run WHERE id = ${runId}::uuid AND ${sameTarget})`)
            const [row] = result.rows
            return row && { archived: row.archived, rerunAllowed: row.rerun_allowed }
        },

        async getRunDetail(id: string): Promise<StoredRunDetail | undefined> {
            if (!isUuid(id)) {
                return undefined
            }

            const expiry = run.callbackTokenExpiresAt
            const [row] = await db
                .select({
                    ...getColumns(run),
                    guardedDeadline: sql<boolean>`isfinite(${expiry})
                    AND ${expiry} = date_trunc('milliseconds', ${expiry})
                    AND ${expiry} >= timestamptz '0001-01-01 00:00:00+00'
                    AND ${expiry} < timestamptz '10000-01-01 00:00:00+00'`
                })
                .from(run)
                .where(eq(run.id, id))
                .limit(1)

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
                    externalRef: row.externalRef as RunDetail['externalRef'],
                    executorState: row.executorState as RunDetail['executorState'],
                    dispatchUncertain: row.dispatchUncertain,
                    callbackTokenHash: row.callbackTokenHash,
                    callbackTokenExpiresAt: row.callbackTokenExpiresAt,
                    guardedCallbackDeadline: row.guardedDeadline ? row.callbackTokenExpiresAt : null,
                    result: row.result as RunDetail['result'],
                    startedAt: row.startedAt,
                    finishedAt: row.finishedAt,
                    timeoutAt: row.timeoutAt,
                    nextReconcileAt: row.nextReconcileAt,
                    createdAt: row.createdAt,
                    updatedAt: row.updatedAt
                }
            )
        },

        async appendRunEvent(runId: string, event: NewRunEvent, now: Date) {
            return isUuid(runId) && (await db.transaction((tx) => insertEvent(tx, runId, event, now))) === 1
        },

        async listRunEvents(runId: string): Promise<RunEventRow[]> {
            if (!isUuid(runId)) {
                return []
            }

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
                payload: row.payload as Record<string, unknown>
            }))
        },

        async listDueRuns({ now, after = '00000000-0000-0000-0000-000000000000', limit }) {
            const unsent = sql`(status = 'queued' AND NOT dispatch_uncertain)`
            const open = (suffix: string) => sql`EXISTS (SELECT 1 FROM job
                WHERE dedupe_key = 'run:' || run.id::text || ${suffix}::text AND ${jobOpenPredicate})`
            const result = await db.execute<{
                id: string
                org_id: string
                unsent: boolean
                dispatch_at: Date | string | null
            }>(sql`
                SELECT id, org_id, ${unsent} AS unsent, dispatch_at
                FROM run
                WHERE ${reconcilePredicate} AND id > ${after}::uuid
                    AND CASE WHEN ${unsent} THEN NOT ${open(':dispatch')}
                        ELSE (next_reconcile_at IS NULL OR next_reconcile_at <= ${now}::timestamptz
                                OR timeout_at <= ${now}::timestamptz)
                            AND NOT ${open(':reconcile')}
                    END
                ORDER BY id LIMIT ${limit}`)

            return result.rows.map((row) => ({
                runId: row.id,
                orgId: row.org_id,
                needs: row.unsent ? ('dispatch' as const) : ('reconcile' as const),
                dispatchAt: row.dispatch_at === null ? null : new Date(row.dispatch_at)
            }))
        },

        async listJobs(): Promise<JobRow[]> {
            return (await db.execute<RawJob>(sql`SELECT ${jobColumns} FROM job`)).rows.map(toJobRow)
        },

        close: () => db.$client.end()
    }
}
