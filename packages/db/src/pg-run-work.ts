// SPDX-License-Identifier: Apache-2.0
// A person's tick and finish on PostgreSQL, locked as their cancellation is.

import type { OrgScope } from '@grantgate/core'
import { type SQL, sql } from 'drizzle-orm'
import { pgProjectMemberCurrent, pgProjectRolesCurrent } from './pg-project-access.ts'
import { acceptsPgText, lockRunWrites } from './pg-run-dispatch.ts'
import { expiryTime, type PgDb, type Tx } from './pg-store.ts'
import { lockPgApprovalSession, pgApprovalSessionCurrent } from './run-approval-session.ts'
import { isPgWriteBusy, sqlState } from './run-callback-result.ts'
import { RunDecisionBusyError, runDecisionFailure } from './run-decision.ts'
import {
    type EvaluatedFinish,
    type EvaluatedTick,
    type PreparedRunWork,
    prepareChecklistTick,
    prepareRunFinish,
    type RunWorkStore,
    type TickOutcome
} from './run-work.ts'

const stale = new Error('Run work evidence changed')

interface Guard {
    tx: Tx
    /** The run while it runs and the person is still who they were, at `instant`. */
    held: SQL
    /** The clock `held` reads, for the statement's FROM. */
    sampled: SQL
    instant: SQL
}

/**
 * Runs `write` with the project, the session and the membership locked, and keeps what it wrote only if the
 * person still is who they were after it. `nothing` answers when the evidence no longer holds.
 */
async function guarded<T>(
    db: PgDb,
    work: PreparedRunWork,
    sent: Parameters<typeof runDecisionFailure>[0],
    nothing: T,
    write: (guard: Guard) => Promise<T>
): Promise<T> {
    const { orgId, runId, projectId, publishedRevisionId, session, access, needsOpenProject } = work
    const texts = [access.orgRole, access.verifiedEmail]
    if (texts.some((value) => value !== null && !acceptsPgText(value))) return nothing
    try {
        return await db.transaction(
            async (tx) => {
                await lockRunWrites(tx, projectId)
                const project = await tx.execute<{ id: string }>(sql`
                    SELECT id FROM project WHERE id = ${projectId}::uuid AND org_id = ${orgId}::uuid
                        AND published_revision_id = ${publishedRevisionId}::uuid
                        ${needsOpenProject ? sql`AND archived_at IS NULL` : sql``}
                    FOR SHARE NOWAIT`)
                if (!project.rows.length) return nothing
                const locked = await lockPgApprovalSession(tx, session)
                if (locked === 'busy') throw new RunDecisionBusyError(sent)
                if (locked !== 'locked') return nothing
                const instant = sql`work_clock.instant`
                const sampled = sql`(SELECT clock_timestamp() AS instant OFFSET 0) AS work_clock`
                const current = sql`${pgApprovalSessionCurrent(session, instant)}
                    AND ${pgProjectRolesCurrent({ orgId, projectId }, access, instant)}
                    AND ${pgProjectMemberCurrent(orgId, access)}`
                const held = sql`run.id = ${runId}::uuid AND run.org_id = ${orgId}::uuid
                    AND run.project_id = ${projectId}::uuid AND run.status = 'running'
                    AND NOT run.dispatch_uncertain AND ${current}`
                const written = await write({ tx, held, sampled, instant })
                // A role or the session can lapse while the rows are written.
                const checked = await tx.execute<{ current: boolean }>(sql`
                    SELECT ${current} AS current FROM ${sampled}`)
                if (checked.rows[0]?.current !== true) throw stale
                return written
            },
            { isolationLevel: 'read committed' }
        )
    } catch (error) {
        if (error === stale) return nothing
        if (error instanceof RunDecisionBusyError || isPgWriteBusy(error))
            throw new RunDecisionBusyError(sent)
        const state = sqlState(error)
        throw runDecisionFailure(sent, state && `SQLSTATE ${state}`)
    }
}

/** The time a write by a person records on the run. */
const recordedAt = (instant: SQL) => expiryTime(sql`date_trunc('milliseconds', ${instant})`)

async function commitPgChecklistTick(db: PgDb, scope: OrgScope, input: EvaluatedTick): Promise<TickOutcome> {
    const tick = prepareChecklistTick(scope, input)
    if (!tick) return 'stale'
    const { runId, itemId, checked, actor, payload } = tick
    const sent = 'checklist tick'

    return guarded<TickOutcome>(db, tick, sent, 'stale', async ({ tx, held, sampled, instant }) => {
        const items = sql`(run.executor_state->'items')`
        // Only a checklist run keeps items: a tick makes no other run look like one.
        const checklist = sql`${held} AND jsonb_typeof(${items}) = 'object'`
        const marked = sql`jsonb_exists(${items}, ${itemId}::text)`
        const due = checked ? sql`NOT ${marked}` : marked
        const at = recordedAt(instant)
        const mark = sql`jsonb_build_object('by', ${actor}::text,
            'at', to_char(${at} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))`
        const next = checked
            ? sql`${items} || jsonb_build_object(${itemId}::text, ${mark})`
            : sql`${items} - ${itemId}::text`
        const updated = await tx.execute<{ id: string }>(sql`
            UPDATE run SET executor_state = jsonb_set(run.executor_state, '{items}', ${next}),
                updated_at = ${at}, version = version + 1
            FROM ${sampled} WHERE ${checklist} AND ${due}
            RETURNING run.id`)
        if (!updated.rows.length) {
            const same = await tx.execute<{ found: boolean }>(sql`
                SELECT EXISTS (SELECT 1 FROM run, ${sampled} WHERE ${checklist} AND NOT (${due})) AS found`)
            return same.rows[0]?.found === true ? 'unchanged' : 'stale'
        }
        const event = await tx.execute<never>(sql`
            INSERT INTO run_event (org_id, run_id, type, payload, actor, created_at)
            SELECT org_id, id, 'checklist_item', ${payload}::jsonb, ${actor}, updated_at
            FROM run WHERE id = ${runId}::uuid`)
        if (event.rowCount !== 1) throw runDecisionFailure(sent)
        return 'recorded'
    })
}

async function commitPgRunFinish(db: PgDb, scope: OrgScope, input: EvaluatedFinish): Promise<boolean> {
    const finish = prepareRunFinish(scope, input)
    if (!finish) return false
    const { runId, runVersion, to, result, payload, actor } = finish
    const sent = 'result'

    return guarded(db, finish, sent, false, async ({ tx, held, sampled, instant }) => {
        const at = recordedAt(instant)
        const updated = await tx.execute<{ id: string }>(sql`
            UPDATE run SET status = ${to}, result = ${result}::jsonb, next_reconcile_at = NULL,
                finished_at = ${at}, updated_at = ${at}, version = version + 1
            FROM ${sampled} WHERE ${held} AND run.version = ${runVersion}
            RETURNING run.id`)
        if (!updated.rows.length) return false
        const event = await tx.execute<never>(sql`
            INSERT INTO run_event (org_id, run_id, type, from_status, to_status, payload, actor, created_at)
            SELECT org_id, id, 'status_changed', 'running', ${to}, ${payload}::jsonb, ${actor}, updated_at
            FROM run WHERE id = ${runId}::uuid`)
        if (event.rowCount !== 1) throw runDecisionFailure(sent)
        return true
    })
}

export function createPgRunWorkStore(db: PgDb): RunWorkStore {
    return {
        commitChecklistTick: (scope, input) => commitPgChecklistTick(db, scope, input),
        commitRunFinish: (scope, input) => commitPgRunFinish(db, scope, input)
    }
}
