// SPDX-License-Identifier: Apache-2.0
// The locks a guarded run write takes on PostgreSQL, and what a dispatch claim holds under them.

import type { DispatchEvidence } from '@grantgate/core'
import { sql } from 'drizzle-orm'
import { isUuid } from './config-store.ts'
import { pgDeploymentRunsStand } from './deployment-runs.ts'
import { limitWriteWaits } from './pg-callback-result.ts'
import { lockProjectRuns } from './pg-project-run-lock.ts'
import type { Tx } from './pg-store.ts'

/** Call first: release and admission writers take the run lock first, so this waits briefly for it. */
export async function lockRunWrites(tx: Tx, projectId: string) {
    // Nothing is locked yet: no writer can be waiting for this one, so no deadlock.
    await limitWriteWaits(tx)
    await lockProjectRuns(tx, projectId.toLowerCase())
    // Config and role writers lock the project before touching their rows. With the run
    // lock held, do not queue behind them or any other writer.
    await tx.execute(sql`SET LOCAL lock_timeout = '1ms'`)
}

/** Whether a text column takes the value at all: PostgreSQL refuses a NUL and a lone surrogate. */
export const acceptsPgText = (value: string) => !value.includes('\u0000') && !/[\uD800-\uDFFF]/u.test(value)

const isInt4 = (value: number) => Number.isInteger(value) && Math.abs(value) <= 2_147_483_647

/** Whether the columns of a run's target take these values. One they refuse matches no row elsewhere. */
export const isPgRunTarget = ({
    releaseRevision,
    actionId,
    environmentId
}: Pick<DispatchEvidence, 'releaseRevision' | 'actionId' | 'environmentId'>) =>
    isInt4(releaseRevision) &&
    [actionId, environmentId].every((value) => value === null || acceptsPgText(value))

/** Whether PostgreSQL can be asked about this evidence without an error. */
export const isDispatchEvidence = (evidence: DispatchEvidence) =>
    [
        evidence.orgId,
        evidence.projectId,
        evidence.releaseId,
        evidence.publishedRevisionId,
        ...(evidence.connection ? [evidence.connection.id] : [])
    ].every(isUuid) &&
    [evidence.releaseRowVersion, evidence.connection?.rowVersion ?? 0].every(isInt4) &&
    isPgRunTarget(evidence)

/**
 * Takes the locks above and holds what a queued run was judged from until the claim commits, so that no
 * publish, release write or connection change lands between the check and the claim. False when any of it
 * changed already; throws when a writer holds one of them.
 */
export async function holdDispatchEvidence(
    tx: Tx,
    evidence: DispatchEvidence,
    runId: string
): Promise<boolean> {
    const { orgId, projectId, releaseId, releaseRevision, releaseRowVersion } = evidence
    const { publishedRevisionId, connection, deploymentRuns } = evidence
    await lockRunWrites(tx, projectId)
    const project = await tx.execute<{ id: string }>(sql`
        SELECT id FROM project WHERE id = ${projectId}::uuid AND org_id = ${orgId}::uuid
            AND archived_at IS NULL AND published_revision_id = ${publishedRevisionId}::uuid
        FOR SHARE NOWAIT`)
    if (!project.rows.length) return false
    const release = await tx.execute<{ id: string }>(sql`
        SELECT id FROM release WHERE id = ${releaseId}::uuid AND org_id = ${orgId}::uuid
            AND project_id = ${projectId}::uuid AND revision = ${releaseRevision}
            AND row_version = ${releaseRowVersion}
        FOR SHARE NOWAIT`)
    if (!release.rows.length) return false
    // Under the project's run lock, so no run of the release is claimed while this claim commits.
    if (deploymentRuns) {
        const query = { orgId, projectId, releaseIds: [releaseId], exceptRunId: runId }
        const read = await tx.execute<{ stands: boolean }>(
            sql`SELECT ${pgDeploymentRunsStand(query, deploymentRuns)} AS stands`
        )
        if (!read.rows[0]?.stands) return false
    }
    if (!connection) return true
    const held = await tx.execute<{ id: string }>(sql`
        SELECT id FROM connection WHERE id = ${connection.id}::uuid AND org_id = ${orgId}::uuid
            AND row_version = ${connection.rowVersion} AND status <> 'disabled'
        FOR SHARE NOWAIT`)
    return held.rows.length > 0
}
