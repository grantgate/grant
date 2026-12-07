// SPDX-License-Identifier: Apache-2.0
// Repositories implementing core ports (.plan/10). This entry is the Node edition (SQLite, Postgres);
// the Workers edition imports `@grantgate/db/d1`.

export { migrationsFolder, openPg, openSqlite, type PgOptions } from './open.ts'
export {
    type CreateRunResult,
    type JobRow,
    MAX_CREATE_ATTEMPTS,
    type NewJob,
    type NewRun,
    type RunRow,
    type RunStore,
    type Transition
} from './store.ts'

export const DIALECTS = ['sqlite', 'postgres', 'd1'] as const
export type Dialect = (typeof DIALECTS)[number]
