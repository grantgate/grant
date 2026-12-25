// SPDX-License-Identifier: Apache-2.0

import {
    CALLBACK_MISMATCH,
    type CallbackEventEvidence,
    type CallbackEventOutcome,
    type CallbackMismatch,
    EVENTS_GRACE_MS
} from '@grantgate/core'
import { type SQL, sql } from 'drizzle-orm'
import {
    CallbackResultBusyError,
    isSqliteBusy,
    prepareCallbackEvent,
    prepareCallbackMismatch,
    sqliteCode
} from './run-callback-result.ts'
import { sqliteCallbackScope } from './sqlite-callback-result.ts'
import type { jobIf, SqliteDriver } from './sqlite-store.ts'

/** Canonical UTC text, or NULL for a time SQLite cannot read. */
const utc = (time: SQL) => sql`strftime('%Y-%m-%dT%H:%M:%fZ', ${time})`

export async function appendSqliteCallbackEvent(
    driver: SqliteDriver,
    input: CallbackEventEvidence,
    /** `jobIf`, which the store hands in: it uses this module. */
    queue: typeof jobIf
): Promise<CallbackEventOutcome> {
    const evidence = prepareCallbackEvent(input)
    if (!evidence) return 'refused'
    const { runId, deadline, payload, type, afterCancel, actor, told, redraw } = evidence
    // SQLite keeps 'now' still while a statement runs, so one statement has one sample.
    const at = sql`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
    const current = sql`${sqliteCallbackScope(evidence)} AND ${at} < ${deadline}`
    const active = sql`run.status IN ('queued', 'running')`
    const finished = utc(sql`COALESCE(run.finished_at, run.updated_at)`)
    // The audit event of the current status holds the real completion sample: a guarded finish can push
    // finished_at ahead of it. An unreadable one is '', so it is not taken for a missing one.
    const audited = sql`(SELECT COALESCE(${utc(sql`audit.created_at`)}, '') FROM run_event AS audit
        WHERE audit.run_id = run.id AND audit.type IN ('status_changed', 'late_update')
            AND audit.to_status = run.status
        ORDER BY audit.id DESC LIMIT 1)`
    const completion = sql`NULLIF(MIN(${finished}, COALESCE(${audited}, ${finished})), '')`
    const since = sql`strftime('%Y-%m-%dT%H:%M:%fZ', ${at}, ${`-${EVENTS_GRACE_MS / 1000} seconds`})`
    // A run cancelled while it might still have been working is reported to however late.
    const open = afterCancel ? sql`run.status = 'cancelled'` : sql`(${active} OR ${completion} >= ${since})`
    // Whether the run has the report of `by` already, asked in the statement that would add it.
    const taken = told
        ? sql`EXISTS (SELECT 1 FROM run_event AS told WHERE told.run_id = ${runId}
            AND json_extract(told.payload, '$.report') = ${told.report} AND told.created_at >= ${told.since})`
        : sql`0`
    // Where the event was added and the run has ended: its card is not drawn again for a note.
    const ended = sql`changes() = 1 AND EXISTS (SELECT 1 FROM run WHERE id = ${runId} AND NOT (${active}))`
    try {
        const [added] = await driver.atomic([
            (db) =>
                db.run(sql`
                    INSERT INTO run_event (org_id, run_id, type, payload, actor, created_at)
                    SELECT org_id, id, ${type}, ${payload}, ${actor}, ${at}
                    FROM run WHERE ${current} AND ${open} AND NOT ${taken}`),
            ...(redraw ? [queue(redraw, ended)] : [])
        ])
        if (added === 1) return 'added'
        // Nothing was written, so this separate read only chooses the answer.
        const [row] = await driver.db.all<{ there: number; late: number }>(sql`
            SELECT EXISTS (SELECT 1 FROM run WHERE ${current} AND ${taken}) AS there,
                EXISTS (SELECT 1 FROM run WHERE ${current} AND NOT (${active})
                    AND ${completion} < ${since}) AS late`)
        if (row?.there) return 'added'
        return row?.late ? 'late' : 'refused'
    } catch (error) {
        const code = sqliteCode(error)
        // Busy on the read above is after a write that added nothing, so this holds there too.
        if (isSqliteBusy(code)) throw new CallbackResultBusyError()
        // The driver error can quote the credential hash and the payload, so only its code is passed on.
        const named = code ? ` (${code})` : ''
        throw new Error(`Could not add the callback event${named}. Retry or contact an administrator.`)
    }
}

/** As `recordCallbackMismatch`: one statement, so the run it judges is the one it writes beside. */
export async function recordSqliteCallbackMismatch(
    driver: SqliteDriver,
    input: CallbackMismatch
): Promise<boolean> {
    const evidence = prepareCallbackMismatch(input)
    if (!evidence) return false
    const { runId, orgId, reported } = evidence
    try {
        const [added] = await driver.atomic([
            (db) =>
                db.run(sql`
                    INSERT INTO run_event (org_id, run_id, type, payload, actor, created_at)
                    SELECT org_id, id, 'error', json_object('during', 'callback', 'code', ${CALLBACK_MISMATCH},
                        'reported', ${reported}, 'provider', status), 'system', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                    FROM run
                    WHERE id = ${runId} AND org_id = ${orgId}
                        AND status IN ('succeeded', 'failed', 'cancelled') AND status <> ${reported}
                        AND json_extract(result, '$.providerStatus') IS NOT NULL
                        AND NOT EXISTS (SELECT 1 FROM run_event AS told WHERE told.run_id = run.id
                            AND told.type = 'error'
                            AND json_extract(told.payload, '$.code') = ${CALLBACK_MISMATCH})`)
        ])
        return added === 1
    } catch (error) {
        const code = sqliteCode(error)
        if (isSqliteBusy(code)) throw new CallbackResultBusyError()
        const named = code ? ` (${code})` : ''
        throw new Error(`Could not add the callback event${named}. Retry or contact an administrator.`)
    }
}
