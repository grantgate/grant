// SPDX-License-Identifier: Apache-2.0
// The runs that say which environments releases have reached (`deploymentsOf` in core): for each release,
// environment, action and build, of those that were or may have been sent, the one that happened last. One
// statement, off `run_release_action_number`, which leads with the release. It reads every run of the
// releases asked: a limit could leave a failure out.

import { type RunStatus, TERMINAL_RUN_STATUSES } from '@grantgate/config-model'
import { CANCELLED_UNCONFIRMED, type DeploymentRun, isPlainRefusal } from '@grantgate/core'
import { type SQL, sql } from 'drizzle-orm'
import { reportedBack } from './run-reads.ts'

export interface DeploymentRunsQuery {
    orgId: string
    projectId: string
    releaseIds: readonly string[]
    /** A run that is being judged, which must not see itself. */
    exceptRunId?: string | undefined
}

/** Lists of constants are written into the text: D1 takes 100 parameters in a statement. */
const listed = (values: readonly (string | number)[], cast = '') =>
    sql.raw(`(${values.map((value) => `'${value}'${cast}`).join(', ')})`)

const PLAIN_REFUSALS = Array.from({ length: 200 }, (_, index) => 400 + index).filter(isPlainRefusal)

/**
 * Whether a run was, or may have been, sent: `runUnstarted` in core answers neither `never` nor `not_yet`.
 * A test holds the two equal. `code` and `refused` read the run's stored error.
 */
const counts = (code: SQL, refused: SQL) => sql`CASE
    WHEN run.status IN ('running', 'succeeded', 'failed', 'timed_out') THEN TRUE
    WHEN run.started_at IS NOT NULL OR run.dispatch_uncertain OR run.external_ref IS NOT NULL THEN TRUE
    WHEN run.status IN ('rejected', 'expired') AND run.callback_token_hash IS NOT NULL THEN TRUE
    WHEN run.status = 'cancelled'
        AND (run.callback_token_hash IS NOT NULL OR ${code} = ${listed([CANCELLED_UNCONFIRMED])}) THEN TRUE
    WHEN run.status = 'dispatch_failed'
        AND (${code} = 'correlation_timeout'
            OR (run.callback_token_hash IS NOT NULL AND NOT ${refused})) THEN TRUE
    ELSE ${reportedBack}
END`

/** The later first, as `DeploymentRun` says. `NULLS LAST` is SQLite's order already, and not Postgres's. */
const byLast = sql`CASE WHEN run.status IN ${listed(TERMINAL_RUN_STATUSES)} THEN 1 ELSE 0 END,
    run.finished_at DESC NULLS LAST, run.number DESC`

const statement = (where: SQL) => sql`SELECT release_id, environment_id, action_id, release_revision, number,
        status, finished_at
    FROM (SELECT run.release_id, run.environment_id, run.action_id, run.release_revision, run.number,
            run.status, run.finished_at,
            row_number() OVER (
                PARTITION BY run.release_id, run.environment_id, run.action_id, run.release_revision
                ORDER BY ${byLast}) AS place
        FROM run WHERE run.environment_id IS NOT NULL AND ${where}) AS ranked
    WHERE place = 1`

/** `+` keeps SQLite from reading the whole project by an index of its own: the releases' index is the one. */
export const sqliteDeploymentRuns = ({ orgId, projectId, releaseIds, exceptRunId }: DeploymentRunsQuery) =>
    statement(sql`run.release_id IN (SELECT value FROM json_each(${JSON.stringify(releaseIds)}))
        AND +run.org_id = ${orgId} AND +run.project_id = ${projectId}
        ${exceptRunId === undefined ? sql`` : sql`AND run.id <> ${exceptRunId}`}
        AND ${counts(
            sql`CASE WHEN json_valid(run.result) THEN json_extract(run.result, '$.error.code') END`,
            sql`COALESCE(CASE WHEN json_valid(run.result)
                THEN json_extract(run.result, '$.error.providerStatus') END, 0) IN ${sql.raw(`(${PLAIN_REFUSALS})`)}`
        )}`)

/** The ids are uuids: the caller has checked. */
export const pgDeploymentRuns = ({ orgId, projectId, releaseIds, exceptRunId }: DeploymentRunsQuery) =>
    statement(sql`run.release_id IN ${releaseIds}
        AND run.org_id = ${orgId}::uuid AND run.project_id = ${projectId}::uuid
        ${exceptRunId === undefined ? sql`` : sql`AND run.id <> ${exceptRunId}::uuid`}
        AND ${counts(
            sql`(run.result -> 'error' ->> 'code')`,
            sql`COALESCE(run.result -> 'error' -> 'providerStatus', '0'::jsonb) IN ${listed(PLAIN_REFUSALS, '::jsonb')}`
        )}`)

/** A row as either database gives it. */
export interface DeploymentRunRow {
    release_id: string
    environment_id: string
    action_id: string
    release_revision: number | bigint | null
    number: number | bigint
    status: string
    finished_at: string | Date | null
}

export const deploymentRun = (row: DeploymentRunRow): DeploymentRun => ({
    releaseId: row.release_id,
    environmentId: row.environment_id,
    actionId: row.action_id,
    releaseRevision: row.release_revision === null ? null : Number(row.release_revision),
    number: Number(row.number),
    status: row.status as RunStatus,
    finishedAt: row.finished_at === null ? null : new Date(row.finished_at)
})

/**
 * True while the counting runs of the release are those of `seen`, standing as they did. Run numbers are
 * unique in a project, so the pairs say it exactly. What a write judged from them holds it to.
 *
 * On PostgreSQL a run can still fail between this and the write, as a callback takes no run lock. A success
 * that was seen stays one, so a condition that guards asks `!= "succeeded"`; one that asks `== "failed"` may
 * be passed by.
 */
const standing = (runs: SQL, pair: SQL, listed: SQL, count: number) =>
    sql`(SELECT count(*) = ${count} AND count(CASE WHEN ${pair} IN (${listed}) THEN 1 END) = ${count}
        FROM (${runs}) AS counting)`

type Seen = readonly Pick<DeploymentRun, 'number' | 'status'>[]
const pairs = (seen: Seen) => JSON.stringify(seen.map(({ number, status }) => `${number}:${status}`))

export const sqliteDeploymentRunsStand = (query: DeploymentRunsQuery, seen: Seen) =>
    standing(
        sqliteDeploymentRuns(query),
        sql`counting.number || ':' || counting.status`,
        sql`SELECT value FROM json_each(${pairs(seen)})`,
        seen.length
    )

export const pgDeploymentRunsStand = (query: DeploymentRunsQuery, seen: Seen) =>
    standing(
        pgDeploymentRuns(query),
        sql`counting.number::text || ':' || counting.status`,
        sql`SELECT jsonb_array_elements_text(${pairs(seen)}::jsonb)`,
        seen.length
    )
