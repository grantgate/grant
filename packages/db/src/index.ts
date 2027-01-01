// SPDX-License-Identifier: Apache-2.0
// Repositories implementing core ports (.plan/10). This entry is the Node edition (SQLite, Postgres);
// the Workers edition imports `@grantgate/db/d1`.

export type {
    AuditEventQuery,
    AuditEventRow,
    AuditNameKind,
    AuditNameQuery,
    AuditNameRow,
    AuditStore,
    NewAuditEvent
} from './audit-store.ts'
export type {
    CardLease,
    CardMessageRow,
    CardMessageStore,
    CardRecord,
    CardUpdateMode
} from './card-message-store.ts'
export {
    type ConfigStore,
    type ConnectionChannel,
    changedRunTargets,
    isSlugClash,
    type NewProject,
    type OpenDraft,
    type OpenDraftResult,
    type PendingRevision,
    PROJECTION_TABLES,
    type ProjectEnvironmentRow,
    type ProjectRow,
    type PublishResult,
    type PublishRevision,
    type RevisionRow,
    type SaveDraft,
    type StoredProjections
} from './config-store.ts'
export {
    type ConnectionDeleteResult,
    type ConnectionRow,
    type ConnectionStore,
    type ConnectionUpdate,
    type ConnectionUpdateResult,
    connectionScope,
    type InboundConnection,
    isConnectionNameClash,
    type KeptSecret,
    keptProjectIds,
    type NewConnection,
    type SealedSecretRow,
    type SecretMeta
} from './connection-store.ts'
export type { LegacyShimStore, OrgSecretRow } from './legacy-shim-store.ts'
export { migrationsFolder, openPg, openSqlite, type PgOptions } from './open.ts'
export { type ListenConnection, type PgChanges, type PgChangesOptions, pgChanges } from './pg-changes.ts'
export type {
    ProjectAccessPerson,
    ProjectRoleStore,
    ProjectRolesWrite,
    ProjectRolesWriteResult,
    RoleBindingRow
} from './project-role-store.ts'
export {
    MAX_PROJECT_SECRETS,
    type ProjectSecretDeleteResult,
    type ProjectSecretMeta,
    type ProjectSecretPlace,
    type ProjectSecretRemoval,
    type ProjectSecretStore,
    type ProjectSecretWrite,
    type ProjectSecretWriteResult,
    projectSecretScope
} from './project-secret-store.ts'
export type { RunWriteSession } from './run-approval-session.ts'
export {
    CallbackResultBusyError,
    type EvaluatedCallbackResult,
    sqliteCode,
    sqlState
} from './run-callback-result.ts'
export type { DueRunCard, RunCardScanStore } from './run-card-store.ts'
export {
    type EvaluatedApproval,
    type EvaluatedCancellation,
    type EvaluatedCompletion,
    type EvaluatedRejection,
    type EvaluatedVote,
    type RunCompletion,
    type RunDecisionStore,
    RunIdUnusableError,
    usableAccountId
} from './run-decision.ts'
export type {
    ActiveRuns,
    FailedBounds,
    ListedRun,
    NewestRun,
    Place,
    PlaceRuns,
    ReleaseNewestRuns,
    ReportableRunRow,
    RequesterBounds,
    Requesters,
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
export {
    AUDIT_ACTOR_TYPES,
    type AuditActorType,
    REVISION_STATUSES,
    type RevisionStatus
} from './schema/shared.ts'
export type { SqliteRunDecisionStore } from './sqlite-store.ts'
export {
    type AuthDatabase,
    type CreateRunResult,
    type DispatchState,
    type DispatchStateQuery,
    type DueRun,
    type DueRunQuery,
    type ExternalResult,
    type GuardedCallbackResultStore,
    type HeldBy,
    type HoldTarget,
    type JobClaim,
    type JobFailure,
    type JobRow,
    LOCK_SECONDS,
    MAX_CREATE_ATTEMPTS,
    type NewJob,
    type NewRun,
    type NewRunEvent,
    type ReleaseEventRow,
    type ReleaseHoldQuery,
    type ReleaseListQuery,
    type ReleaseStore,
    type RunAdmissionSnapshot,
    type RunDetail,
    type RunEventRow,
    type RunHoldQuery,
    type RunHolds,
    type RunPeople,
    type RunPerson,
    type RunRow,
    type RunSource,
    type RunStore,
    runJobKey,
    type Store,
    type StoredRunDetail,
    type Transition
} from './store.ts'
export { telling } from './telling.ts'

export const DIALECTS = ['sqlite', 'postgres', 'd1'] as const
export type Dialect = (typeof DIALECTS)[number]
