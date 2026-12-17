// SPDX-License-Identifier: Apache-2.0

import { type SQL, type SQLWrapper, sql } from 'drizzle-orm'

/** SQLite stores role expiry as canonical UTC text; invalid imported times grant nothing. */
export const sqliteRoleInForce = (expires: SQLWrapper, instant: SQL) => sql`
    (${expires} IS NULL OR (
        ${expires} = strftime('%Y-%m-%dT%H:%M:%fZ', ${expires}, '+0 seconds')
        AND ${expires} > ${instant}
    ))`
