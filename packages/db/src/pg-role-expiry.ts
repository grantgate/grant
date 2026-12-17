// SPDX-License-Identifier: Apache-2.0

import { type SQL, type SQLWrapper, sql } from 'drizzle-orm'

// A null binding is permanent. A non-null expiry must be representable by the application clock.
const representable = (expires: SQLWrapper) =>
    sql`isfinite(${expires}) AND ${expires} <= timestamptz '275760-09-13 00:00:00+00'`

export const pgRoleInForce = (expires: SQLWrapper, instant: SQL) =>
    sql`(${expires} IS NULL OR (${expires} > ${instant} AND ${representable(expires)}))`

/** First integer millisecond when a finite PostgreSQL timestamp is reached. */
const ceilMillis = (instant: SQLWrapper) => sql`
    round(extract(epoch FROM date_trunc('milliseconds', ${instant})) * 1000)
    + CASE WHEN ${instant} > date_trunc('milliseconds', ${instant}) THEN 1 ELSE 0 END`

/** First integer application-clock millisecond at which the binding is no longer live. */
export const pgRoleExpiryMillis = (expires: SQLWrapper) => sql<number | null>`CASE
    WHEN ${expires} IS NULL THEN NULL
    WHEN ${representable(expires)} THEN ${ceilMillis(expires)}
    ELSE '-Infinity'::float8
END::float8`

/** Match timestamp ordering in the expiry UPDATE, including imported infinities. */
export const pgApprovalDueAt = (expires: SQLWrapper) => sql<number | null>`CASE
    WHEN isfinite(${expires}) THEN ${ceilMillis(expires)}
    ELSE extract(epoch FROM ${expires})
END::float8`
