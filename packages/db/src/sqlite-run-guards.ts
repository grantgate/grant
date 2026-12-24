// SPDX-License-Identifier: Apache-2.0
// Conditions SQLite and D1 writes on runs share: admission, transitions and the completing approval.

import { sql } from 'drizzle-orm'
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
