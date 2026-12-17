// SPDX-License-Identifier: Apache-2.0

import { type SQL, type SQLWrapper, sql } from 'drizzle-orm'

// A null binding is permanent. A non-null expiry must be representable by the application clock.
const representable = (expires: SQLWrapper) =>
    sql`isfinite(${expires}) AND ${expires} <= timestamptz '275760-09-13 00:00:00+00'`

export const pgRoleInForce = (expires: SQLWrapper, instant: SQL) =>
    sql`(${expires} IS NULL OR (${expires} > ${instant} AND ${representable(expires)}))`

/** First integer application-clock millisecond at which the binding is no longer live. */
export const pgRoleExpiryMillis = (expires: SQLWrapper) => sql<number | null>`CASE
    WHEN ${expires} IS NULL THEN NULL
    WHEN ${representable(expires)} THEN
        round(extract(epoch FROM date_trunc('milliseconds', ${expires})) * 1000)
        + CASE WHEN ${expires} > date_trunc('milliseconds', ${expires}) THEN 1 ELSE 0 END
    ELSE '-Infinity'::float8
END::float8`
