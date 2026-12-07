// SPDX-License-Identifier: Apache-2.0
// Repositories implementing core ports on SQLite, Postgres and D1 (.plan/10).

export const DIALECTS = ['sqlite', 'postgres', 'd1'] as const
export type Dialect = (typeof DIALECTS)[number]
