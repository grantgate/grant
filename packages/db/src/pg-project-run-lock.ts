// SPDX-License-Identifier: Apache-2.0

import { sql } from 'drizzle-orm'
import type { Tx } from './pg-store.ts'

const projectRunKey = (projectId: string) => sql`hashtextextended('run:' || ${projectId}::uuid::text, 0)`

/** Release writers take this first too: admission must not hold a release row while waiting for an
 * approval row that a concurrent release write holds while updating related releases. */
export const lockProjectRuns = (tx: Tx, projectId: string) =>
    tx.execute(sql`SELECT pg_advisory_xact_lock(${projectRunKey(projectId)})`)

export async function tryLockProjectRuns(tx: Tx, projectId: string): Promise<boolean> {
    const result = await tx.execute<{ locked: boolean }>(
        sql`SELECT pg_try_advisory_xact_lock(${projectRunKey(projectId)}) AS locked`
    )
    return result.rows[0]?.locked === true
}
