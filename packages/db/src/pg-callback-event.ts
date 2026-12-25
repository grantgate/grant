// SPDX-License-Identifier: Apache-2.0

import {
    CALLBACK_MISMATCH,
    type CallbackEventEvidence,
    type CallbackEventOutcome,
    type CallbackMismatch,
    EVENTS_GRACE_MS
} from '@grantgate/core'
import { sql } from 'drizzle-orm'
import { limitWriteWaits, pgCallbackScope } from './pg-callback-result.ts'
import type { insertJob, PgDb } from './pg-store.ts'
import {
    CallbackResultBusyError,
    isPgWriteBusy,
    prepareCallbackEvent,
    prepareCallbackMismatch,
    sqlState
} from './run-callback-result.ts'

export async function appendPgCallbackEvent(
    db: PgDb,
    input: CallbackEventEvidence,
    /** `insertJob`, which the store hands in: it uses this module. */
    queue: typeof insertJob
): Promise<CallbackEventOutcome> {
    const evidence = prepareCallbackEvent(input)
    if (!evidence) return 'refused'
    const { runId, deadline, payload, type, afterCancel, actor, told, redraw } = evidence
    const { credential, owned } = pgCallbackScope(evidence)
    const active = sql`(run.status COLLATE "C" IN ('queued', 'running'))`
    // The audit event of the current status holds the real completion sample: a guarded finish can push
    // finished_at ahead of it. LEAST ignores a run that has no such event.
    const completion = sql`LEAST(COALESCE(run.finished_at, run.updated_at), (
        SELECT audit.created_at FROM run_event AS audit WHERE audit.run_id = run.id
            AND audit.type COLLATE "C" IN ('status_changed', 'late_update')
            AND audit.to_status COLLATE "C" = run.status
        ORDER BY audit.id DESC LIMIT 1))`
    try {
        return await db.transaction(
            async (tx): Promise<CallbackEventOutcome> => {
                await limitWriteWaits(tx)
                // Shared, so events do not block each other, while the row cannot change before the commit. One
                // report that must not be added twice is written by one at a time, to see the one before it.
                const lock = told ? sql`FOR NO KEY UPDATE` : sql`FOR SHARE`
                const locked = await tx.execute<{ id: string }>(
                    sql`SELECT id FROM run WHERE ${credential} ${lock}`
                )
                if (!locked.rows.length) return 'refused'
                // One sample, taken after any lock wait, for every check and for created_at.
                const tick = await tx.execute<{ now: string }>(sql`
                    SELECT to_char(pg_catalog.clock_timestamp() AT TIME ZONE 'UTC',
                        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS now`)
                const now = tick.rows[0]?.now
                if (now === undefined) throw new Error('No database time')
                const at = sql`${now}::timestamptz`
                const since = sql`${at} - ${`${EVENTS_GRACE_MS} milliseconds`}::interval`
                const current = sql`${credential} AND ${owned} AND ${at} < ${deadline}::timestamptz`
                // An infinite or out of range completion is neither within the grace nor late. A run cancelled
                // while it might still have been working is reported to however late.
                const open = afterCancel
                    ? sql`run.status COLLATE "C" = 'cancelled'`
                    : sql`(${active} OR (${completion} >= ${since}
                        AND ${completion} < timestamptz '10000-01-01 00:00:00+00'))`
                const taken = told
                    ? sql`EXISTS (SELECT 1 FROM run_event AS told WHERE told.run_id = ${runId}::uuid
                        AND told.payload ->> 'report' = ${told.report}
                        AND told.created_at >= ${told.since}::timestamptz)`
                    : sql`FALSE`
                const written = await tx.execute<{ id: string }>(sql`
                    INSERT INTO run_event (org_id, run_id, type, payload, actor, created_at)
                    SELECT org_id, id, ${type}::text, ${payload}::jsonb, ${actor}::text, ${at}
                    FROM run WHERE ${current} AND ${open} AND NOT ${taken}
                    RETURNING id`)
                if (written.rows.length) {
                    // The row is locked, so it has ended here or ends after the event is there.
                    const ended = redraw
                        ? await tx.execute<{ id: string }>(
                              sql`SELECT id FROM run WHERE id = ${runId}::uuid AND NOT ${active}`
                          )
                        : undefined
                    if (redraw && ended?.rows.length) await queue(tx, redraw)
                    return 'added'
                }
                const there = await tx.execute<{ id: string }>(sql`
                    SELECT id FROM run WHERE ${current} AND ${taken}`)
                if (there.rows.length) return 'added'
                const late = await tx.execute<{ id: string }>(sql`
                    SELECT id FROM run WHERE ${current} AND NOT ${active} AND ${completion} < ${since}
                        AND ${completion} >= timestamptz '0001-01-01 00:00:00+00'`)
                return late.rows.length ? 'late' : 'refused'
            },
            { isolationLevel: 'read committed' }
        )
    } catch (error) {
        if (isPgWriteBusy(error)) throw new CallbackResultBusyError()
        // The driver error can quote the credential hash and the payload: pass on its SQLSTATE only.
        const state = sqlState(error)
        const code = state === undefined ? '' : ` (SQLSTATE ${state})`
        throw new Error(`Could not add the callback event${code}. Retry or contact an administrator.`)
    }
}

/** As `recordCallbackMismatch`. */
export async function recordPgCallbackMismatch(db: PgDb, input: CallbackMismatch): Promise<boolean> {
    const evidence = prepareCallbackMismatch(input)
    if (!evidence) return false
    const { runId, orgId, reported } = evidence
    try {
        return await db.transaction(
            async (tx) => {
                await limitWriteWaits(tx)
                // Held until the commit, so that the next writer's statement sees this one's event.
                const locked = await tx.execute<{ id: string }>(sql`
                    SELECT id FROM run WHERE id = ${runId}::uuid AND org_id = ${orgId}::uuid FOR UPDATE`)
                if (!locked.rows.length) return false
                const written = await tx.execute<{ id: string }>(sql`
                    INSERT INTO run_event (org_id, run_id, type, payload, actor, created_at)
                    SELECT org_id, id, 'error', jsonb_build_object('during', 'callback',
                        'code', ${CALLBACK_MISMATCH}::text, 'reported', ${reported}::text, 'provider', status),
                        'system', pg_catalog.clock_timestamp()
                    FROM run
                    WHERE id = ${runId}::uuid
                        AND status COLLATE "C" IN ('succeeded', 'failed', 'cancelled')
                        AND status COLLATE "C" <> ${reported}::text
                        AND result ->> 'providerStatus' IS NOT NULL
                        AND NOT EXISTS (SELECT 1 FROM run_event AS told WHERE told.run_id = run.id
                            AND told.type COLLATE "C" = 'error'
                            AND told.payload ->> 'code' = ${CALLBACK_MISMATCH}::text)
                    RETURNING id`)
                return written.rows.length > 0
            },
            { isolationLevel: 'read committed' }
        )
    } catch (error) {
        if (isPgWriteBusy(error)) throw new CallbackResultBusyError()
        const state = sqlState(error)
        const code = state === undefined ? '' : ` (SQLSTATE ${state})`
        throw new Error(`Could not add the callback event${code}. Retry or contact an administrator.`)
    }
}
