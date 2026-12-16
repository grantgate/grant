// SPDX-License-Identifier: Apache-2.0

import type { OrgScope } from '@grantgate/core'
import { type SQL, sql } from 'drizzle-orm'
import { isUuid } from './config-store.ts'

/** Run and approver IDs come from the authorized stored rows, not their request spellings. */
export function approvalHistoryParameters(
    { orgId }: OrgScope,
    runId: string,
    approverId: string,
    approvedBy: readonly string[]
) {
    const uuid = (id: string) => typeof id === 'string' && isUuid(id)
    const canonical = (id: string) => uuid(id) && id.toLowerCase() === id
    // Approval subject and actor keys are canonical even on SQLite/D1. Never fold a stored key.
    if (!uuid(orgId) || !canonical(runId) || !canonical(approverId) || !Array.isArray(approvedBy))
        return undefined
    const history = [...new Set(approvedBy)]
    if (!history.every(canonical) || history.includes(approverId)) return undefined
    return Object.freeze({
        orgId,
        runId,
        approverId,
        approvedBy: Object.freeze(history),
        approvedByJson: JSON.stringify(history)
    })
}

export type HistoryParameters = NonNullable<ReturnType<typeof approvalHistoryParameters>>

const historyMatches = (org: SQL, run: SQL, approver: SQL, expected: SQL) => sql`
    EXISTS (
        SELECT 1 FROM run AS subject INNER JOIN project AS owner
            ON owner.id = subject.project_id AND owner.org_id = subject.org_id
        WHERE subject.id = ${run} AND subject.org_id = ${org}
    )
    AND NOT EXISTS (
        SELECT 1 FROM approval AS decision
        WHERE decision.subject_type = 'run' AND decision.subject_id = ${run}
            AND decision.kind = 'standard' AND decision.approver_id = ${approver}
    )
    AND NOT EXISTS (
        WITH actual(id) AS (
            SELECT recorded.approver_id FROM approval AS recorded
            WHERE recorded.org_id = ${org} AND recorded.subject_type = 'run'
                AND recorded.subject_id = ${run} AND recorded.kind = 'standard'
                AND recorded.decision = 'approved'
        ), expected(id) AS (${expected})
        SELECT 1 FROM (
            SELECT id FROM actual EXCEPT SELECT id FROM expected
        ) AS unexpected
        UNION ALL
        SELECT 1 FROM (
            SELECT id FROM expected EXCEPT SELECT id FROM actual
        ) AS missing
    )`

/** Use in the decision mutation itself. This checks history, not eligibility, status or deadline. */
export const sqliteApprovalHistoryMatches = ({
    orgId,
    runId,
    approverId,
    approvedByJson
}: HistoryParameters) =>
    historyMatches(
        sql`${orgId}`,
        sql`${runId}`,
        sql`${approverId}`,
        sql`SELECT value FROM json_each(${approvedByJson})`
    )

/**
 * Use in READ COMMITTED, holding the current project row and the run row through commit.
 * Follow the existing project-before-run lock order. Every vote writer must take the same run lock.
 */
export const pgApprovalHistoryMatches = ({ orgId, runId, approverId, approvedByJson }: HistoryParameters) =>
    historyMatches(
        sql`${orgId}::uuid`,
        sql`${runId}::uuid`,
        sql`${approverId}::uuid`,
        sql`SELECT value::uuid FROM jsonb_array_elements_text(${approvedByJson}::jsonb)`
    )
