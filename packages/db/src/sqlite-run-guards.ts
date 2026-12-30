// SPDX-License-Identifier: Apache-2.0
// Conditions SQLite and D1 writes on runs share: admission, transitions and the completing approval.

import type { DispatchEvidence } from '@grantgate/core'
import { type SQL, sql } from 'drizzle-orm'
import { sqliteDeploymentRunsStand } from './deployment-runs.ts'
import { rerunStillAllows } from './run-decision.ts'
import type { NewRun, RunAdmission } from './store.ts'

export const sameRunTarget = (
    input: Pick<NewRun, 'orgId' | 'projectId' | 'releaseId' | 'actionId' | 'environmentId'>,
    admission: Pick<RunAdmission, 'releaseRevision'>
) =>
    sql`org_id = ${input.orgId} AND project_id = ${input.projectId}
        AND release_id = ${input.releaseId} AND release_revision = ${admission.releaseRevision}
        AND action_id = ${input.actionId} AND environment_id IS ${input.environmentId}`

/** The database's own clock, in epoch milliseconds. */
export const databaseClock = sql`CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4) AS INTEGER)`
/** True only while the database's clock is in [from, until). */
export const withinTimeWindow = (window: { from: number; until: number }) => sql`
    (${databaseClock}) >= ${window.from} AND (${databaseClock}) < ${window.until}`

/**
 * The time an expiry or a cancellation records on `run`: `at`, or the run's creation or last update when that
 * is later. Imported text is compared as the instant it names, in canonical form. It is left out when it does
 * not start with a date or strftime cannot read it, as with a short offset such as +07.
 */
export const expiryTime = (at: SQL) => {
    // strftime also reads 'now', 'subsec' and bare numbers (Julian days) as times, so only dates reach it.
    const usable = (column: SQL) => sql`COALESCE(CASE
        WHEN ${column} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'
        THEN strftime('%Y-%m-%dT%H:%M:%fZ', ${column}, '+0 seconds') END, '')`
    return sql`MAX(${at}, ${usable(sql`run.created_at`)}, ${usable(sql`run.updated_at`)})`
}

/**
 * True only for the queued run `runId` while everything it was judged from is stored as it was read, and the
 * rerun rule still allows it.
 */
export const dispatchEvidenceHolds = (evidence: DispatchEvidence, runId: string) => {
    const { orgId, projectId, releaseId, releaseRevision, releaseRowVersion, publishedRevisionId } = evidence
    const { connection, rerun, deploymentRuns } = evidence
    const deployed = deploymentRuns
        ? sqliteDeploymentRunsStand(
              { orgId, projectId, releaseIds: [releaseId], exceptRunId: runId },
              deploymentRuns
          )
        : sql`TRUE`
    const sameTarget = sameRunTarget(evidence, evidence)
    const connected = connection
        ? sql`EXISTS (SELECT 1 FROM connection WHERE id = ${connection.id} AND org_id = ${orgId}
            AND row_version = ${connection.rowVersion} AND status <> 'disabled')`
        : sql`TRUE`
    return sql`${sameTarget}
        AND EXISTS (SELECT 1 FROM project WHERE id = ${projectId} AND org_id = ${orgId}
            AND archived_at IS NULL AND published_revision_id = ${publishedRevisionId})
        AND EXISTS (SELECT 1 FROM release WHERE id = ${releaseId} AND org_id = ${orgId}
            AND project_id = ${projectId} AND revision = ${releaseRevision}
            AND row_version = ${releaseRowVersion})
        AND ${connected}
        AND ${deployed}
        AND ${rerunStillAllows(rerun, sql`${runId}`, sameTarget)}`
}
