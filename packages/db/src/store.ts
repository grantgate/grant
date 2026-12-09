// SPDX-License-Identifier: Apache-2.0
// Run, release and job repositories (.plan/10 §8, §9, §11, §12.2). One contract, one implementation per dialect; the
// contract tests run the same scenarios against SQLite, D1 and Postgres.

import type { ReleaseEventType, RunEventType, RunStatus } from '@grantgate/config-model'
import type {
    ApiTokenRepository,
    NewJob,
    NewRelease,
    NewRunEvent,
    OrgScope,
    ReleaseRecord,
    ReleaseRepository,
    ReleaseWrite,
    RunDetail,
    RunRepository,
    RunTransition,
    SetupRepository
} from '@grantgate/core'
import { type ConfigStore, isUuid } from './config-store.ts'

export type RunSource = 'web' | 'chat' | 'api' | 'agent'

export interface NewRun {
    id: string
    orgId: string
    projectId: string
    actionId: string
    releaseId: string
    environmentId: string | null
    /** From runLocks() in core. */
    lockKey: string | null
    envKey: string | null
    envExclusive: boolean
    status: 'created' | 'queued'
    actorId: string
    source: RunSource
    idempotencyKey?: string | null
    now: Date
}

export interface RunRow {
    id: string
    number: number
    status: RunStatus
    lockKey: string | null
    actorId: string
    version: number
}

export interface JobRow {
    id: string
    type: string
    status: string
    attempts: number
    payload: unknown
    dedupeKey: string | null
}

export type CreateRunResult =
    | { created: true; run: RunRow }
    /** Someone holds the lock or the environment: the caller answers "Started by <holder.actorId>". */
    | { created: false; reason: 'locked'; holder: RunRow }
    /** The same run id or idempotency key was used before: the caller returns the earlier run. */
    | { created: false; reason: 'duplicate'; existing: RunRow }

/** A conditional status change, with the columns and run events that go with it (core's RunTransition). */
export type Transition = RunTransition

export interface RunEventRow {
    id: number
    runId: string
    type: RunEventType
    fromStatus: RunStatus | null
    toStatus: RunStatus | null
    payload: Record<string, unknown>
    actor: string
    createdAt: Date
}

export type { NewJob, NewRunEvent, RunDetail }

export interface RunStore extends RunRepository {
    /**
     * Inserts the run and its jobs atomically. The run number is assigned here. If the run is not
     * inserted by this call (lock held, duplicate id or idempotency key), no job is written.
     */
    createRun(run: NewRun, jobs?: readonly NewJob[]): Promise<CreateRunResult>
    /**
     * Conditional status change. True only for the caller whose update changed the row; only that
     * caller's patch, run events and jobs are written.
     */
    transition(transition: Transition, jobs?: readonly NewJob[]): Promise<boolean>
    /** Oldest first. */
    listRunEvents(runId: string): Promise<RunEventRow[]>
    /** Enqueue with dedupe: false when an open job with the same dedupe key exists. */
    enqueue(job: NewJob): Promise<boolean>
    /**
     * Claims up to `limit` ready jobs for one worker. Concurrent workers never get the same job, and a
     * job that has used up max_attempts is marked `dead` instead of being claimed again.
     */
    claimJobs(worker: string, limit: number, now: Date): Promise<JobRow[]>
    getRun(id: string): Promise<RunRow | undefined>
    listJobs(): Promise<JobRow[]>
    close(): Promise<void>
}

export interface ReleaseEventRow {
    id: number
    releaseId: string
    type: ReleaseEventType
    payload: Record<string, unknown>
    actor: string
    createdAt: Date
}

/**
 * Releases and their events (.plan/10 §8). Each write is one atomic group: the release row, then its events,
 * superseded releases, expired runs and jobs, which are written only when the row write itself won.
 */
export interface ReleaseStore extends ReleaseRepository {
    getRelease(scope: OrgScope, id: string): Promise<ReleaseRecord | undefined>
    /** Oldest first. */
    listReleaseEvents(scope: OrgScope, releaseId: string): Promise<ReleaseEventRow[]>
}

/**
 * A new release's ids are UUIDs on every dialect: Postgres stores them as uuid, and SQLite and D1 refuse the
 * same input rather than accept what Postgres would not.
 */
export function assertReleaseIds(release: NewRelease) {
    const bad = (['id', 'orgId', 'projectId', 'configRevisionId'] as const).filter(
        (key) => !isUuid(release[key])
    )

    if (bad.length > 0) {
        throw new Error(
            `A release needs UUIDs for ${bad.join(', ')}: got ${bad.map((key) => release[key]).join(', ')}`
        )
    }
}

/** The seed a write that supersedes or restores must carry for its card jobs. */
export function cardSeedOf(write: ReleaseWrite): string | undefined {
    if ((write.supersede || write.restore) && !write.cardSeed) {
        throw new Error('A release write that supersedes or restores needs a cardSeed from the IdGenerator')
    }

    return write.cardSeed
}

/** createRun retries this often when it loses a run-number race or a lock holder finishes meanwhile. */
export const MAX_CREATE_ATTEMPTS = 5

export const LOCK_SECONDS = 60

/**
 * What @grantgate/auth needs to run Better Auth on this database: the Drizzle instance, its dialect and
 * the `auth_` tables. The db package never imports Better Auth; the app wires the two together.
 */
export interface AuthDatabase {
    db: unknown
    provider: 'sqlite' | 'pg'
    schema: Record<string, unknown>
}

/** Every repository of one database, sharing its connection. */
export type Store = RunStore &
    ReleaseStore &
    ConfigStore &
    SetupRepository &
    ApiTokenRepository & { authDatabase: AuthDatabase }
