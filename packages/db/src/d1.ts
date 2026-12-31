// SPDX-License-Identifier: Apache-2.0
// Workers edition entry, `@grantgate/db/d1`. Imports no Node API, native driver or filesystem code.
// D1 has no interactive transactions; batch() is its atomic unit (.plan/10 §21). Migrations are applied
// ahead of time with the SQL files in migrations/sqlite (wrangler in the Workers edition, Phase 6).

import { drizzle } from 'drizzle-orm/d1'
import { sqliteAuthSchema } from './schema/sqlite-auth.ts'
import { createSqliteApiTokenStore } from './sqlite-api-token-store.ts'
import { createSqliteAuditStore } from './sqlite-audit-store.ts'
import { createSqliteCardMessageStore } from './sqlite-card-message-store.ts'
import { createSqliteConfigStore } from './sqlite-config-store.ts'
import { createSqliteConnectionStore } from './sqlite-connection-store.ts'
import { createSqliteLegacyShimStore } from './sqlite-legacy-shim-store.ts'
import { createSqliteMemberWrites } from './sqlite-member-writes.ts'
import { createSqliteProjectRoleStore } from './sqlite-project-role-store.ts'
import { createSqliteProjectSecretStore } from './sqlite-project-secret-store.ts'
import { createSqliteReleaseStore } from './sqlite-release-store.ts'
import { createSqliteRunCardStore } from './sqlite-run-card-store.ts'
import { createSqliteRunReadStore } from './sqlite-run-reads.ts'
import { createSqliteSetupStore } from './sqlite-setup-store.ts'
import {
    createSqliteStore,
    type SqliteDb,
    type SqliteDriver,
    type SqliteRunDecisionStore
} from './sqlite-store.ts'
import type { GuardedCallbackResultStore, Store } from './store.ts'

const changesOf = (result: unknown) =>
    (result as { meta?: { changes?: number } } | undefined)?.meta?.changes ?? 0

export type { ConfigStore } from './config-store.ts'
export type { ConnectionStore } from './connection-store.ts'
export type { LegacyShimStore, OrgSecretRow } from './legacy-shim-store.ts'
export type { RunWriteSession } from './run-approval-session.ts'
export { CallbackResultBusyError, type EvaluatedCallbackResult } from './run-callback-result.ts'
export type {
    EvaluatedApproval,
    EvaluatedCancellation,
    EvaluatedCompletion,
    EvaluatedRejection,
    EvaluatedVote,
    RunCompletion,
    RunDecisionStore
} from './run-decision.ts'
export type {
    ListedRun,
    RunDecisionRow,
    RunEventPage,
    RunListQuery,
    RunReadStore,
    RunRef,
    ViewedRun
} from './run-reads.ts'
export type { EvaluatedReplayExpiry } from './run-replay-expiry.ts'
export type {
    EvaluatedFinish,
    EvaluatedRunWork,
    EvaluatedTick,
    RunWorkStore,
    TickOutcome
} from './run-work.ts'
export type { SqliteRunDecisionStore } from './sqlite-store.ts'
export type {
    AuthDatabase,
    DispatchState,
    DispatchStateQuery,
    GuardedCallbackResultStore,
    ReleaseStore,
    RunStore,
    Store,
    StoredRunDetail
} from './store.ts'

export function openD1(binding: D1Database): GuardedCallbackResultStore & Store & SqliteRunDecisionStore {
    const db = drizzle(binding)

    const driver: SqliteDriver = {
        db: db as unknown as SqliteDb,
        async atomic(statements) {
            if (statements.length === 0) {
                return []
            }

            const queries = statements.map((statement) => statement(db as unknown as SqliteDb))
            const results = await db.batch(queries as unknown as Parameters<typeof db.batch>[0])

            return (results as readonly unknown[]).map(changesOf)
        },
        async atomicTaking(take, rest) {
            const queries = [take, ...rest].map((statement) => statement(db as unknown as SqliteDb))
            const [rows, ...results] = (await db.batch(
                queries as unknown as Parameters<typeof db.batch>[0]
            )) as readonly unknown[]

            return { rows: rows as unknown[], changes: results.map(changesOf) }
        },
        async atomicResult(statements, result) {
            const queries = [
                ...statements.map((statement) => statement(db as unknown as SqliteDb)),
                db.all(result)
            ]
            const results = await db.batch(queries as unknown as Parameters<typeof db.batch>[0])
            const rows = results.at(-1) as readonly { changed: unknown }[] | undefined
            return rows?.[0]?.changed
        },
        async atomicRows(statements) {
            const queries = statements.map((statement) => statement(db as unknown as SqliteDb))
            const results = (await db.batch(
                queries as unknown as Parameters<typeof db.batch>[0]
            )) as readonly unknown[]

            return results.map((result) => {
                if (Array.isArray(result)) return result
                const rows = (result as { results?: unknown[] }).results

                return rows ?? []
            })
        },
        async close() {}
    }

    return {
        ...createSqliteStore(driver),
        ...createSqliteReleaseStore(driver),
        ...createSqliteRunReadStore(driver),
        ...createSqliteConfigStore(driver),
        ...createSqliteSetupStore(driver),
        ...createSqliteApiTokenStore(driver),
        ...createSqliteAuditStore(driver),
        ...createSqliteConnectionStore(driver),
        ...createSqliteLegacyShimStore(driver),
        ...createSqliteCardMessageStore(driver),
        ...createSqliteRunCardStore(driver),
        ...createSqliteProjectRoleStore(driver),
        ...createSqliteProjectSecretStore(driver),
        authDatabase: {
            db,
            provider: 'sqlite',
            schema: sqliteAuthSchema,
            memberWrites: () => createSqliteMemberWrites(driver)
        }
    }
}
