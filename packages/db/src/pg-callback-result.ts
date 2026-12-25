// SPDX-License-Identifier: Apache-2.0

import type { CallbackStartEvidence } from '@grantgate/core'
import { sql } from 'drizzle-orm'
import { tryLockProjectRuns } from './pg-project-run-lock.ts'
import type { PgDb, Tx } from './pg-store.ts'
import {
    type CallbackCredential,
    CallbackResultBusyError,
    type EvaluatedCallbackResult,
    isPgWriteBusy,
    prepareCallbackResult,
    prepareCallbackStart,
    sqlState
} from './run-callback-result.ts'

const refused = new Error('Callback result write was refused')
const inconsistent = new Error('Callback result could not be confirmed')

/** The run a credential was read from, and the project and release that must still own it. */
export function pgCallbackScope({ runId, orgId, projectId, releaseId, hash, deadline }: CallbackCredential) {
    // Keep comparisons exact even when the database's default text collation is case insensitive.
    const credential = sql`id = ${runId}::uuid AND org_id = ${orgId}::uuid AND project_id = ${projectId}::uuid
        AND release_id = ${releaseId}::uuid
        AND callback_token_hash COLLATE "C" = ${hash} AND callback_token_expires_at = ${deadline}::timestamptz`
    const owner = sql`id = ${projectId}::uuid AND org_id = ${orgId}::uuid`
    const releaseOwner = sql`id = ${releaseId}::uuid AND org_id = ${orgId}::uuid AND project_id = ${projectId}::uuid`
    const owned = sql`EXISTS (SELECT 1 FROM project WHERE ${owner})
        AND EXISTS (SELECT 1 FROM release WHERE ${releaseOwner})`
    return { credential, owner, releaseOwner, owned }
}

/** Caps lock and statement waits for this transaction, keeping any tighter limit already set. */
export const limitWriteWaits = (tx: Tx) =>
    tx.execute(sql`
        SELECT set_config(name, LEAST(COALESCE(NULLIF(setting::integer, 0), cap), cap)::text, true)
        FROM pg_settings JOIN (VALUES ('lock_timeout', 250), ('statement_timeout', 2000))
        AS limits(parameter, cap) ON parameter = name`)

/** False for a write this module refused; otherwise throws what may be said of the failure. */
function failed(error: unknown, what: 'result' | 'start'): false {
    if (error === refused) return false
    if (error instanceof CallbackResultBusyError || isPgWriteBusy(error)) throw new CallbackResultBusyError()
    // Neither the credential hash nor callback payload belongs in an error or log message, so only the
    // SQLSTATE of the driver error is passed on.
    const state = sqlState(error)
    const code = state === undefined ? '' : ` (SQLSTATE ${state})`
    throw new Error(`Could not commit the callback ${what}${code}. Retry or contact an administrator.`)
}

export async function commitPgCallbackResult(db: PgDb, input: EvaluatedCallbackResult): Promise<boolean> {
    const evidence = prepareCallbackResult(input)
    if (!evidence) return false
    const { runId, orgId, projectId, version, from, to, deadline, type, result, payload, actor } = evidence
    const { credential, owner, releaseOwner, owned } = pgCallbackScope(evidence)
    const before = sql`${credential} AND ${owned} AND version = ${version} AND status COLLATE "C" = ${from}
        AND created_at >= timestamptz '0001-01-01 00:00:00+00'
        AND updated_at >= timestamptz '0001-01-01 00:00:00+00'
        AND (started_at IS NULL OR started_at >= timestamptz '0001-01-01 00:00:00+00')
        AND (finished_at IS NULL OR finished_at >= timestamptz '0001-01-01 00:00:00+00')
        AND GREATEST(created_at, updated_at, started_at, finished_at) < timestamptz '10000-01-01 00:00:00+00'
        AND (${from}::text COLLATE "C" <> 'dispatch_failed' OR result->'error'->>'code' COLLATE "C" = 'correlation_timeout')`
    try {
        return await db.transaction(
            async (tx) => {
                const live = sql`pg_catalog.clock_timestamp() < ${deadline}::timestamptz`
                await limitWriteWaits(tx)
                // Reject already-expired or stale evidence before the project lock, then check again.
                const current = await tx.execute<{ id: string }>(sql`
                    SELECT id FROM run WHERE ${before} AND ${live}`)
                if (!current.rows.length) return false
                // Serialize succeeded history with the same project key as admission before taking a row lock.
                if (to === 'succeeded' && !(await tryLockProjectRuns(tx, projectId)))
                    throw new CallbackResultBusyError()
                const project = await tx.execute<{ id: string }>(sql`
                    SELECT id FROM project WHERE ${owner} AND ${live} FOR SHARE NOWAIT`)
                if (!project.rows.length) return false
                const release = await tx.execute<{ id: string }>(sql`
                    SELECT id FROM release WHERE ${releaseOwner} FOR SHARE NOWAIT`)
                if (!release.rows.length) return false
                const target = await tx.execute<{ id: string }>(sql`
                    SELECT id FROM run WHERE ${before} AND ${live} FOR UPDATE NOWAIT`)
                if (!target.rows.length) return false
                // Snapshot the count before any writes. Older matching events are not this operation's audit.
                const matchingAudit = sql`audit.run_id = ${runId}::uuid AND audit.org_id = ${orgId}::uuid
                    AND audit.type COLLATE "C" = ${type} AND audit.from_status COLLATE "C" = ${from}
                    AND audit.to_status COLLATE "C" = ${to}
                    AND audit.actor COLLATE "C" = ${actor}`
                const history = await tx.execute<{ count: string }>(sql`
                    SELECT count(*)::text AS count FROM run_event AS audit WHERE ${matchingAudit}`)
                const previousCount = history.rows[0]?.count
                if (previousCount === undefined) throw inconsistent
                const written = await tx.execute<{ finish: string; start: string; recorded_at: string }>(sql`
                    WITH tick AS MATERIALIZED (SELECT pg_catalog.clock_timestamp() AS instant),
                    stamp AS MATERIALIZED (
                        SELECT subject.id AS run_id, tick.instant, subject.started_at AS original_start,
                            GREATEST(date_trunc('milliseconds', tick.instant), subject.created_at,
                                subject.updated_at, subject.started_at, subject.finished_at) AS finish
                        FROM run AS subject CROSS JOIN tick WHERE subject.id = ${runId}::uuid
                    )
                    UPDATE run SET status = ${to}, version = version + 1,
                        result = ${result}::jsonb, dispatch_uncertain = false, next_reconcile_at = NULL,
                        started_at = COALESCE(started_at, stamp.finish), finished_at = stamp.finish,
                        updated_at = stamp.finish
                    FROM stamp WHERE run.id = stamp.run_id AND ${before} AND stamp.instant < ${deadline}::timestamptz
                        AND stamp.finish >= timestamptz '0001-01-01 00:00:00+00'
                        AND stamp.finish < timestamptz '10000-01-01 00:00:00+00'
                    RETURNING to_char(stamp.finish AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS finish,
                        to_char(COALESCE(stamp.original_start, stamp.finish) AT TIME ZONE 'UTC',
                                'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS start,
                        to_char(stamp.instant AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded_at`)
                const stamp = written.rows[0]
                if (!stamp) {
                    const stillEligible = await tx.execute<{ id: string }>(sql`
                        SELECT id FROM run WHERE ${before} AND ${live}`)
                    throw stillEligible.rows.length ? inconsistent : refused
                }
                const finished = sql`${stamp.finish}::timestamptz`
                const recordedAt = sql`${stamp.recorded_at}::timestamptz`
                const after = sql`${credential} AND ${owned} AND version = ${version + 1} AND status COLLATE "C" = ${to}
                    AND result = ${result}::jsonb AND NOT dispatch_uncertain AND next_reconcile_at IS NULL
                    AND finished_at = ${finished} AND finished_at = updated_at
                    AND started_at = ${stamp.start}::timestamptz
                    AND started_at <= finished_at AND created_at <= finished_at`
                const event = await tx.execute<{ id: string }>(sql`
                    INSERT INTO run_event (org_id, run_id, type, from_status, to_status, payload, actor, created_at)
                    SELECT org_id, id, ${type}, ${from}, ${to}, ${payload}::jsonb, ${actor}, ${recordedAt}
                    FROM run WHERE ${after} RETURNING id::text AS id`)
                const eventId = event.rows[0]?.id
                if (eventId === undefined) throw inconsistent
                await tx.execute(sql`SET CONSTRAINTS ALL IMMEDIATE`)
                const check = await tx.execute<{ recorded: boolean }>(sql`
                    SELECT EXISTS (SELECT 1 FROM run WHERE ${after} AND EXISTS (
                            SELECT 1 FROM run_event AS audit WHERE ${matchingAudit}
                            HAVING count(*) = ${previousCount}::bigint + 1 AND bool_or(audit.id = ${eventId}::bigint
                                AND audit.payload = ${payload}::jsonb AND audit.created_at = ${recordedAt}))) AS recorded`)
                if (check.rows[0]?.recorded !== true) throw inconsistent
                const final = await tx.execute<{ live: boolean }>(sql`SELECT ${live} AS live`)
                if (final.rows[0]?.live !== true) throw refused
                return true
            },
            { isolationLevel: 'read committed' }
        )
    } catch (error) {
        return failed(error, 'result')
    }
}

/** As the result write, for a run that a report proved started: see `commitCallbackStart`. */
export async function commitPgCallbackStart(db: PgDb, input: CallbackStartEvidence): Promise<boolean> {
    const evidence = prepareCallbackStart(input)
    if (!evidence) return false
    const { runId, version, started, links, deadline, payload, actor } = evidence
    const { credential, owner, releaseOwner, owned } = pgCallbackScope(evidence)
    const before = sql`${credential} AND ${owned} AND version = ${version} AND status COLLATE "C" = 'queued'
        AND dispatch_uncertain
        AND created_at >= timestamptz '0001-01-01 00:00:00+00'
        AND updated_at >= timestamptz '0001-01-01 00:00:00+00'
        AND GREATEST(created_at, updated_at) < timestamptz '10000-01-01 00:00:00+00'`
    const kept = sql`executor_state - 'correlationError'::text - 'lateLookups'::text`
    const state =
        links === undefined
            ? kept
            : sql`jsonb_set(COALESCE(${kept}, '{}'::jsonb), '{reportedLinks}', ${links}::jsonb)`
    try {
        return await db.transaction(
            async (tx) => {
                const live = sql`pg_catalog.clock_timestamp() < ${deadline}::timestamptz`
                await limitWriteWaits(tx)
                const current = await tx.execute<{ id: string }>(
                    sql`SELECT id FROM run WHERE ${before} AND ${live}`
                )
                if (!current.rows.length) return false
                const project = await tx.execute<{ id: string }>(sql`
                    SELECT id FROM project WHERE ${owner} AND ${live} FOR SHARE NOWAIT`)
                if (!project.rows.length) return false
                const release = await tx.execute<{ id: string }>(sql`
                    SELECT id FROM release WHERE ${releaseOwner} FOR SHARE NOWAIT`)
                if (!release.rows.length) return false
                const target = await tx.execute<{ id: string }>(sql`
                    SELECT id FROM run WHERE ${before} AND ${live} FOR UPDATE NOWAIT`)
                if (!target.rows.length) return false
                const written = await tx.execute<{ recorded_at: string }>(sql`
                    WITH tick AS MATERIALIZED (SELECT pg_catalog.clock_timestamp() AS instant)
                    UPDATE run SET status = 'running', version = version + 1, dispatch_uncertain = false,
                        executor_state = ${state}, started_at = ${started}::timestamptz,
                        next_reconcile_at = timeout_at,
                        updated_at = GREATEST(date_trunc('milliseconds', tick.instant), created_at, updated_at)
                    FROM tick WHERE ${before} AND tick.instant < ${deadline}::timestamptz
                    RETURNING to_char(tick.instant AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded_at`)
                const recordedAt = written.rows[0]?.recorded_at
                if (recordedAt === undefined) throw refused
                const event = await tx.execute<{ id: string }>(sql`
                    INSERT INTO run_event (org_id, run_id, type, from_status, to_status, payload, actor, created_at)
                    SELECT org_id, id, 'status_changed', 'queued', 'running', ${payload}::jsonb, ${actor},
                        ${recordedAt}::timestamptz
                    FROM run WHERE id = ${runId}::uuid RETURNING id::text AS id`)
                if (!event.rows.length) throw inconsistent
                await tx.execute(sql`SET CONSTRAINTS ALL IMMEDIATE`)
                const final = await tx.execute<{ live: boolean }>(sql`SELECT ${live} AS live`)
                if (final.rows[0]?.live !== true) throw refused
                return true
            },
            { isolationLevel: 'read committed' }
        )
    } catch (error) {
        return failed(error, 'start')
    }
}
