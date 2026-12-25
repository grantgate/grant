// SPDX-License-Identifier: Apache-2.0
// A person's tick and finish on SQLite and D1. They serialize writers, so one statement checks and writes.

import type { OrgScope } from '@grantgate/core'
import { type SQL, sql } from 'drizzle-orm'
import { sqliteApprovalSessionCurrent } from './run-approval-session.ts'
import {
    type EvaluatedFinish,
    type EvaluatedTick,
    type PreparedRunWork,
    prepareChecklistTick,
    prepareRunFinish,
    type TickOutcome
} from './run-work.ts'
import { currentProjectAccess } from './sqlite-project-access.ts'
import { inserted, writeFailure } from './sqlite-run-decision.ts'
import { expiryTime } from './sqlite-run-guards.ts'
import type { SqliteDriver } from './sqlite-store.ts'

const instant = sql`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`

/** The run while it runs, its project still as judged, and the person still who they were. */
const workable = (work: PreparedRunWork) => {
    const { orgId, runId, projectId, publishedRevisionId, session, access, needsOpenProject } = work

    return sql`id = ${runId} AND org_id = ${orgId} AND project_id = ${projectId}
        AND status = 'running' AND dispatch_uncertain = 0
        AND EXISTS (SELECT 1 FROM project WHERE id = ${projectId} AND org_id = ${orgId}
            AND published_revision_id = ${publishedRevisionId}
            ${needsOpenProject ? sql`AND archived_at IS NULL` : sql``})
        AND ${sqliteApprovalSessionCurrent(session)}
        AND ${currentProjectAccess({ orgId, projectId }, access, instant)}`
}

export async function commitSqliteChecklistTick(
    driver: SqliteDriver,
    scope: OrgScope,
    input: EvaluatedTick
): Promise<TickOutcome> {
    const tick = prepareChecklistTick(scope, input)
    if (!tick) return 'stale'
    const { runId, itemId, checked, actor, payload } = tick
    // Only a checklist run keeps items: a tick makes no other run look like one.
    const held = sql`${workable(tick)} AND json_type(executor_state, '$.items') = 'object'`
    // The id is compared and merged as a key, never put into a JSON path.
    const marked = sql`EXISTS (SELECT 1 FROM json_each(run.executor_state, '$.items') WHERE key = ${itemId})`
    const due: SQL = checked ? sql`NOT ${marked}` : marked
    const token = crypto.randomUUID()
    const won = sql`id = ${runId} AND op_token = ${token}`
    const at = expiryTime(instant)
    // A null in a merge patch removes its key (RFC 7396).
    const mark = checked ? sql`json_object('by', ${actor}, 'at', ${at})` : sql`NULL`
    try {
        return (await driver.atomicResult(
            [
                (db) =>
                    db.run(sql`
                        UPDATE run SET
                            executor_state = json_patch(executor_state,
                                json_object('items', json_object(${itemId}, ${mark}))),
                            updated_at = ${at}, version = version + 1, op_token = ${token}
                        WHERE ${held} AND ${due}`),
                ...inserted(
                    sql`INSERT INTO run_event (org_id, run_id, type, payload, actor, created_at)
                        SELECT org_id, id, 'checklist_item', ${payload}, ${actor}, updated_at
                        FROM run WHERE ${won}`,
                    won
                )
            ],
            sql`SELECT CASE WHEN EXISTS (SELECT 1 FROM run WHERE ${won}) THEN 'recorded'
                WHEN EXISTS (SELECT 1 FROM run WHERE ${held} AND NOT (${due})) THEN 'unchanged'
                ELSE 'stale' END AS changed`
        )) as TickOutcome
    } catch (error) {
        throw writeFailure(error, 'checklist tick')
    }
}

export async function commitSqliteRunFinish(
    driver: SqliteDriver,
    scope: OrgScope,
    input: EvaluatedFinish
): Promise<boolean> {
    const finish = prepareRunFinish(scope, input)
    if (!finish) return false
    const { runId, runVersion, to, result, payload, actor } = finish
    const token = crypto.randomUUID()
    const won = sql`id = ${runId} AND op_token = ${token}`
    const at = expiryTime(instant)
    try {
        const [finished] = await driver.atomic([
            (db) =>
                db.run(sql`
                    UPDATE run SET status = ${to}, result = ${result}, next_reconcile_at = NULL,
                        finished_at = ${at}, updated_at = ${at}, version = version + 1, op_token = ${token}
                    WHERE ${workable(finish)} AND version = ${runVersion}`),
            ...inserted(
                sql`INSERT INTO run_event (org_id, run_id, type, from_status, to_status, payload, actor, created_at)
                    SELECT org_id, id, 'status_changed', 'running', ${to}, ${payload}, ${actor}, updated_at
                    FROM run WHERE ${won}`,
                won
            )
        ])
        return finished === 1
    } catch (error) {
        throw writeFailure(error, 'result')
    }
}
