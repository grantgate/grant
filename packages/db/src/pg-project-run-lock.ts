// SPDX-License-Identifier: Apache-2.0

import { sql } from 'drizzle-orm'
import type { Tx } from './pg-store.ts'

const projectRunKey = (projectId: string) => sql`hashtextextended('run:' || ${projectId}::uuid::text, 0)`

/**
 * Taken before any row lock by run admission, replay approval expiry, run approval, rejection and
 * cancellation, a person's tick and finish, the dispatch claim, release writes and whoever records a new
 * success: `transition`, a person's finish, and the callback writer, which only tries.
 * Admission reads the succeeded history under it for the rerun rules, and release writes whether a release
 * was deployed, so a success, even a late one of a run holding no action lock, cannot commit between read
 * and write. Release writers also need it because admission must not hold a release row while waiting for
 * an approval row that a concurrent release write holds while updating related releases.
 */
export const lockProjectRuns = (tx: Tx, projectId: string) =>
    tx.execute(sql`SELECT pg_advisory_xact_lock(${projectRunKey(projectId)})`)

export async function tryLockProjectRuns(tx: Tx, projectId: string): Promise<boolean> {
    const result = await tx.execute<{ locked: boolean }>(
        sql`SELECT pg_try_advisory_xact_lock(${projectRunKey(projectId)}) AS locked`
    )
    return result.rows[0]?.locked === true
}
