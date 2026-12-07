// SPDX-License-Identifier: Apache-2.0
// Spike of the run and job repositories (.plan/10 §9, §11, §12.2). One contract, one implementation
// per dialect; the contract tests in test/ run the same scenarios against SQLite, D1 and Postgres.

import type { RunStatus } from '@grantgate/config-model'

export type RunSource = 'web' | 'chat' | 'api' | 'agent'

export interface NewRun {
    id: string
    orgId: string
    projectId: string
    number: number
    actionId: string
    releaseId: string
    environmentId: string | null
    /** From lockKey() in core. null means the action takes no lock (scope `none`). */
    lockKey: string | null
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
}

export interface RunRow {
    id: string
    status: RunStatus
    lockKey: string | null
    actorId: string
    version: number
}

export interface JobRow {
    id: string
    type: string
    status: string
    payload: unknown
    dedupeKey: string | null
}

export type CreateRunResult =
    | { created: true }
    /** Someone holds the lock: the caller answers "Started by <holder.actorId>". */
    | { created: false; reason: 'locked'; holder: RunRow }
    /** The same idempotency key was used before: the caller returns the earlier run. */
    | { created: false; reason: 'duplicate'; existing: RunRow }

export interface Transition {
    id: string
    from: readonly RunStatus[]
    to: RunStatus
    now: Date
}

export interface RunStore {
    /**
     * Inserts the run and its jobs atomically. If the lock is held, nothing is written: no run and,
     * crucially, no job, so a losing press can never dispatch (.plan/10 §12.2).
     */
    createRun(run: NewRun, jobs?: readonly NewJob[]): Promise<CreateRunResult>
    /** Conditional status change; the jobs are written only when this caller wins the transition. */
    transition(transition: Transition, jobs?: readonly NewJob[]): Promise<boolean>
    /** Enqueue with dedupe: false when an open job with the same dedupe key exists. */
    enqueue(job: NewJob): Promise<boolean>
    /** Claims up to `limit` ready jobs for one worker; concurrent workers never get the same job. */
    claimJobs(worker: string, limit: number, now: Date): Promise<JobRow[]>
    getRun(id: string): Promise<RunRow | undefined>
    listJobs(): Promise<JobRow[]>
    close(): Promise<void>
}
