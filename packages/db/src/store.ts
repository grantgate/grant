// SPDX-License-Identifier: Apache-2.0
// Run and job repositories (.plan/10 §9, §11, §12.2). One contract, one implementation per dialect; the
// contract tests run the same scenarios against SQLite, D1 and Postgres.

import type { RunStatus } from '@grantgate/config-model'
import type { ConfigStore } from './config-store.ts'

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

export interface NewJob {
    id: string
    orgId: string | null
    type: string
    payload: unknown
    priority?: number
    runAt: Date
    dedupeKey?: string | null
    maxAttempts?: number
    /**
     * What to do when an open job already has this dedupe key. `fail` (the default) aborts the whole
     * atomic group, so a dispatch can never vanish silently; `skip` is for jobs where one pending copy is
     * enough, such as refreshing a card.
     */
    onDuplicate?: 'fail' | 'skip'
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

export interface Transition {
    id: string
    from: readonly RunStatus[]
    to: RunStatus
    now: Date
}

export interface RunStore {
    /**
     * Inserts the run and its jobs atomically. The run number is assigned here. If the run is not
     * inserted by this call (lock held, duplicate id or idempotency key), no job is written.
     */
    createRun(run: NewRun, jobs?: readonly NewJob[]): Promise<CreateRunResult>
    /** Conditional status change. True only for the caller whose update changed the row; only that
     *  caller's jobs are written. */
    transition(transition: Transition, jobs?: readonly NewJob[]): Promise<boolean>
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
export type Store = RunStore & ConfigStore & { authDatabase: AuthDatabase }
