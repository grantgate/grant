// SPDX-License-Identifier: Apache-2.0

import type { CallbackStartEvidence } from '@grantgate/core'
import { type SQL, sql } from 'drizzle-orm'
import {
    type CallbackCredential,
    CallbackResultBusyError,
    type EvaluatedCallbackResult,
    isSqliteBusy,
    prepareCallbackResult,
    prepareCallbackStart,
    sqliteCode
} from './run-callback-result.ts'
import type { SqliteDriver } from './sqlite-store.ts'

/** The run a credential was read from, still owned by its project and release. */
export const sqliteCallbackScope = (c: CallbackCredential) =>
    sql`id = ${c.runId} AND org_id = ${c.orgId} AND project_id = ${c.projectId}
        AND release_id = ${c.releaseId}
        AND callback_token_hash COLLATE BINARY = ${c.hash} AND callback_token_expires_at = ${c.deadline}
        AND EXISTS (SELECT 1 FROM project WHERE id = ${c.projectId} AND org_id = ${c.orgId})
        AND EXISTS (SELECT 1 FROM release WHERE id = ${c.releaseId} AND org_id = ${c.orgId} AND project_id = ${c.projectId})`

// The supported schema has no triggers on run or run_event. Each write checks this in its batch: without that
// invariant, an ignored UPDATE can leave side effects indistinguishable from a miss.
const triggers = (schema: 'sqlite_schema' | 'sqlite_temp_schema') => sql`
    SELECT 1 FROM ${sql.identifier(schema)} WHERE type = 'trigger' AND lower(tbl_name) IN ('run', 'run_event')`
const supportedSchema = sql`NOT EXISTS (${triggers('sqlite_schema')})
    AND NOT EXISTS (${triggers('sqlite_temp_schema')})`

/** A stored time in the one form the guarded writers compare. */
const canonical = (column: SQL) =>
    sql`(${column} >= '0001-' AND ${column} = strftime('%Y-%m-%dT%H:%M:%fZ', ${column}, '+0 seconds'))`

/** Throws what may be said of a failed write. */
async function failed(driver: SqliteDriver, error: unknown, what: 'result' | 'start'): Promise<never> {
    const code = sqliteCode(error)
    if (isSqliteBusy(code)) throw new CallbackResultBusyError()
    // A transport failure can leave the outcome unknown. Never infer rollback from error text; only report a
    // precondition that is still observable. The json() guards of the writes fail as SQLITE_ERROR.
    const named = code ? ` (${code})` : ''
    let reason = `Could not commit the callback ${what}${named}. Read the current run before retrying.`
    try {
        const [row] = await driver.db.all<{ main: number; temp: number }>(sql`
            SELECT EXISTS (${triggers('sqlite_schema')}) AS main,
                EXISTS (${triggers('sqlite_temp_schema')}) AS temp`)
        if (row?.main || row?.temp) {
            reason =
                `Could not commit the callback ${what}: a trigger on run or run_event is not supported. ` +
                'Drop it; sqlite_schema and sqlite_temp_schema list triggers. Then read the current run ' +
                'before retrying.'
        }
    } catch {
        // The database cannot be read either, so the outcome stays unknown.
    }
    throw new Error(reason)
}

export async function commitSqliteCallbackResult(
    driver: SqliteDriver,
    input: EvaluatedCallbackResult
): Promise<boolean> {
    const evidence = prepareCallbackResult(input)
    if (!evidence) return false
    const { runId, version, from, to, deadline, type, result, payload, actor } = evidence
    const token = `${crypto.randomUUID()}:`
    const at = sql`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
    const finished = sql`MAX(${at}, created_at, updated_at, COALESCE(started_at, ${at}), COALESCE(finished_at, ${at}))`
    const credential = sqliteCallbackScope(evidence)
    const before = sql`${credential} AND typeof(version) = 'integer' AND version = ${version}
        AND status = ${from} AND ${at} < ${deadline}
        AND created_at >= '0001-' AND created_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+0 seconds')
        AND updated_at >= '0001-' AND updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0 seconds')
        AND (started_at IS NULL OR (started_at >= '0001-'
            AND started_at = strftime('%Y-%m-%dT%H:%M:%fZ', started_at, '+0 seconds')))
        AND (finished_at IS NULL OR (finished_at >= '0001-'
            AND finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', finished_at, '+0 seconds')))
        AND (${from} <> 'dispatch_failed' OR (
            (SELECT count(*) FROM json_each(run.result) WHERE key = 'error') = 1
            AND EXISTS (SELECT 1 FROM json_each(run.result) AS err
                WHERE err.key = 'error' AND err.type = 'object'
                AND (SELECT count(*) FROM json_each(err.value) WHERE key = 'code') = 1
                AND EXISTS (SELECT 1 FROM json_each(err.value)
                    WHERE key = 'code' AND type = 'text' AND value = 'correlation_timeout'))))`
    const winner = sql`id = ${runId} AND substr(op_token, 1, ${token.length}) = ${token}`
    // The operation marker carries the exact recorded, finished and started instants of the UPDATE.
    const recordedAt = sql`substr(op_token, ${token.length + 1}, 24)`
    const started = sql`COALESCE(started_at, ${finished})`
    const after = sql`${credential} AND (${winner}) AND version = ${version + 1} AND status = ${to}
        AND result = ${result} AND dispatch_uncertain = 0 AND next_reconcile_at IS NULL
        AND finished_at = substr(op_token, ${token.length + 25}, 24) AND finished_at = updated_at
        AND started_at = substr(op_token, ${token.length + 49}, 24)
        AND ${recordedAt} < ${deadline} AND ${recordedAt} = strftime('%Y-%m-%dT%H:%M:%fZ', ${recordedAt}, '+0 seconds')
        AND started_at <= finished_at AND created_at <= finished_at`
    try {
        const changed = await driver.atomicResult(
            [
                (db) =>
                    db.run(sql`SELECT CASE WHEN NOT (${supportedSchema})
                    THEN json('unsupported callback trigger') END`),
                (db) =>
                    db.run(sql`
                    UPDATE run SET status = ${to}, version = version + 1,
                        op_token = ${token} || ${at} || ${finished} || ${started},
                        result = ${result}, dispatch_uncertain = 0, next_reconcile_at = NULL,
                        started_at = ${started}, finished_at = ${finished}, updated_at = ${finished}
                    WHERE ${before}`),
                (db) =>
                    db.run(sql`SELECT CASE WHEN changes() <> (SELECT count(*) FROM run WHERE ${winner})
                    THEN json('callback result was not recorded') END`),
                (db) =>
                    db.run(sql`
                    INSERT INTO run_event (org_id, run_id, type, from_status, to_status, payload, actor, created_at)
                    SELECT org_id, id, ${type}, ${from}, ${to}, ${payload}, ${actor}, ${recordedAt}
                    FROM run WHERE ${winner}`),
                (db) =>
                    db.run(sql`SELECT CASE WHEN changes() <> (SELECT count(*) FROM run WHERE ${winner})
                    OR (changes() = 1 AND NOT EXISTS (SELECT 1 FROM run WHERE ${after} AND EXISTS (
                        SELECT 1 FROM run_event AS audit WHERE audit.id = last_insert_rowid()
                            AND audit.run_id = run.id AND audit.org_id = run.org_id AND audit.type = ${type}
                            AND audit.from_status = ${from} AND audit.to_status = ${to}
                            AND audit.actor = ${actor} AND audit.payload = ${payload}
                            AND audit.created_at = ${recordedAt})))
                    THEN json('callback audit event was not recorded') END`)
            ],
            sql`SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM run WHERE ${winner}) THEN 0
                WHEN (${at} < ${deadline}) IS TRUE THEN 1
                ELSE json('callback deadline passed before the write was confirmed') END AS changed`
        )
        return changed === 1
    } catch (error) {
        return failed(driver, error, 'result')
    }
}

/** As the result write, for a run that a report proved started: see `commitCallbackStart`. */
export async function commitSqliteCallbackStart(
    driver: SqliteDriver,
    input: CallbackStartEvidence
): Promise<boolean> {
    const evidence = prepareCallbackStart(input)
    if (!evidence) return false
    const { runId, version, started, links, deadline, payload, actor } = evidence
    const token = `${crypto.randomUUID()}:`
    const at = sql`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
    const before = sql`${sqliteCallbackScope(evidence)} AND typeof(version) = 'integer' AND version = ${version}
        AND status = 'queued' AND dispatch_uncertain = 1 AND ${at} < ${deadline}
        AND ${canonical(sql`created_at`)} AND ${canonical(sql`updated_at`)}`
    const kept = sql`json_remove(executor_state, '$.correlationError', '$.lateLookups')`
    const state =
        links === undefined ? kept : sql`json_set(COALESCE(${kept}, '{}'), '$.reportedLinks', json(${links}))`
    const winner = sql`id = ${runId} AND substr(op_token, 1, ${token.length}) = ${token}`
    const recordedAt = sql`substr(op_token, ${token.length + 1}, 24)`
    try {
        const changed = await driver.atomicResult(
            [
                (db) =>
                    db.run(sql`SELECT CASE WHEN NOT (${supportedSchema})
                    THEN json('unsupported callback trigger') END`),
                (db) =>
                    db.run(sql`
                    UPDATE run SET status = 'running', version = version + 1, op_token = ${token} || ${at},
                        dispatch_uncertain = 0, executor_state = ${state}, started_at = ${started},
                        next_reconcile_at = timeout_at, updated_at = MAX(${at}, created_at, updated_at)
                    WHERE ${before}`),
                (db) =>
                    db.run(sql`SELECT CASE WHEN changes() <> (SELECT count(*) FROM run WHERE ${winner})
                    THEN json('callback start was not recorded') END`),
                (db) =>
                    db.run(sql`
                    INSERT INTO run_event (org_id, run_id, type, from_status, to_status, payload, actor, created_at)
                    SELECT org_id, id, 'status_changed', 'queued', 'running', ${payload}, ${actor}, ${recordedAt}
                    FROM run WHERE ${winner}`),
                (db) =>
                    db.run(sql`SELECT CASE WHEN changes() <> (SELECT count(*) FROM run WHERE ${winner})
                    THEN json('callback audit event was not recorded') END`)
            ],
            sql`SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM run WHERE ${winner}) THEN 0
                WHEN (${at} < ${deadline}) IS TRUE THEN 1
                ELSE json('callback deadline passed before the write was confirmed') END AS changed`
        )
        return changed === 1
    } catch (error) {
        return failed(driver, error, 'start')
    }
}
