// SPDX-License-Identifier: Apache-2.0
// The job runner (09 §8.3): claims the jobs it has handlers for, a few at a time, runs each within its claim,
// and records how it went. A failure that may pass is tried again later, with backoff; one that will not, or
// a job out of attempts, is dead. Jobs of types without a handler stay queued for the code that will run them.

import { ConnectorError } from '@grantgate/connector-sdk'
import type { Clock } from '@grantgate/core'
import { type JobClaim, type JobFailure, type JobRow, LOCK_SECONDS, type RunStore } from '@grantgate/db'
import type { ScheduledTask } from './scheduler.ts'

export interface JobContext {
    /** Aborted when the job runs out of time: stop, so its claim is not taken over mid-way. */
    signal: AbortSignal
}

export type JobHandler = (job: JobRow, context: JobContext) => Promise<void>

/** A failure that trying again will not fix: the job is dead at once, whatever attempts it has left. */
export class PermanentJobError extends Error {
    readonly code: string

    constructor(code: string, message: string) {
        super(message)
        this.name = 'PermanentJobError'
        this.code = code
    }
}

export interface JobLog {
    warn(fields: object, message: string): void
    error(fields: object, message: string): void
}

export interface JobRunnerOptions {
    store: Pick<RunStore, 'claimJobs' | 'completeJob' | 'failJob'>
    handlers: Readonly<Record<string, JobHandler>>
    /** This process, as `locked_by`: unique among the workers sharing the queue. */
    worker: string
    concurrency: number
    pollMs: number
    clock: Clock
    log: JobLog
    /** In [0, 1): the jitter of a retry. */
    random?: () => number
    /** A job's time; JOB_TIMEOUT_MS unless a test needs less. */
    timeoutMs?: number
}

/** A job's time, short of its claim, so it fails here before another worker may take it over. */
export const JOB_TIMEOUT_MS = (LOCK_SECONDS - 10) * 1000
/** The longest wait before a retry (09 §8.3). */
export const MAX_BACKOFF_MS = 5 * 60_000

/** `min(2^attempts × 1 s, 5 min)`, plus up to 20% so retries of many jobs do not arrive together. */
export function backoff(attempts: number, random: () => number): number {
    const base = Math.min(2 ** attempts * 1000, MAX_BACKOFF_MS)

    return Math.round(base * (1 + 0.2 * random()))
}

const MAX_MESSAGE = 500

/** What is kept of a failure: a code, a message cut short, and whether trying again may help. */
export function failureOf(error: unknown, timeoutMs = JOB_TIMEOUT_MS): JobFailure {
    const message = Array.from(error instanceof Error ? error.message : String(error))
        .slice(0, MAX_MESSAGE)
        .join('')

    if (error instanceof PermanentJobError) {
        return { code: error.code, message, retryable: false }
    }

    if (error instanceof ConnectorError) {
        return { code: error.code, message, retryable: error.options.retryable }
    }

    if (error instanceof DOMException && error.name === 'TimeoutError') {
        return {
            code: 'timeout',
            message: `The job did not finish within ${timeoutMs / 1000} seconds.`,
            retryable: true
        }
    }

    return { code: 'internal', message, retryable: true }
}

/** Resolves after `ms`, or as soon as the signal is aborted. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        if (signal.aborted) {
            resolve()
            return
        }

        const timer = setTimeout(done, ms)

        function done() {
            clearTimeout(timer)
            signal.removeEventListener('abort', done)
            resolve()
        }

        signal.addEventListener('abort', done, { once: true })
    })
}

/** Rejects with the signal's reason once it is aborted. */
const abortedBy = (signal: AbortSignal) =>
    new Promise<never>((_, reject) => {
        if (signal.aborted) {
            reject(signal.reason)
            return
        }

        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })

export interface JobRunner {
    /** Claims what free slots allow and starts it: how many jobs started. */
    poll(): Promise<number>
    /** Resolves once every job started so far has finished. */
    idle(): Promise<void>
    /** Polls until stopped, waiting `pollMs` when there is nothing to do. */
    start(): void
    /**
     * Stops claiming, and waits up to `graceMs` for the jobs running. One still running after that keeps its
     * claim until it lapses; another worker then takes it over.
     */
    stop(graceMs: number): Promise<void>
}

export function createJobRunner(options: JobRunnerOptions): JobRunner {
    const { store, handlers, worker, concurrency, pollMs, clock, log } = options
    const random = options.random ?? Math.random
    const timeoutMs = options.timeoutMs ?? JOB_TIMEOUT_MS
    const types = Object.keys(handlers)
    const running = new Set<Promise<void>>()
    const stopping = new AbortController()
    let loop: Promise<void> | undefined

    async function run(job: JobRow) {
        const claim: JobClaim = { id: job.id, worker, attempts: job.attempts }
        const signal = AbortSignal.timeout(timeoutMs)

        try {
            const handler = handlers[job.type]

            if (!handler) {
                throw new PermanentJobError('no_handler', `This server has no handler for ${job.type} jobs.`)
            }

            // A handler that does not stop when told still loses its claim here, not mid-way to another worker.
            await Promise.race([handler(job, { signal }), abortedBy(signal)])

            if (!(await store.completeJob(claim, clock.now()))) {
                log.warn(
                    { jobId: job.id, type: job.type },
                    'a job finished after its claim lapsed; another worker may have run it again'
                )
            }
        } catch (error) {
            const failure = failureOf(error, timeoutMs)
            const retryAt =
                failure.retryable && job.attempts < job.maxAttempts
                    ? new Date(clock.now().getTime() + backoff(job.attempts, random))
                    : null

            log.warn(
                { jobId: job.id, type: job.type, attempts: job.attempts, ...failure, retryAt },
                retryAt ? 'a job failed and will be tried again' : 'a job failed for good'
            )

            try {
                await store.failJob(claim, failure, retryAt, clock.now())
            } catch (recordError) {
                log.error(
                    { err: recordError, jobId: job.id, type: job.type },
                    'cannot record a job failure; the job is claimed again once its claim lapses'
                )
            }
        }
    }

    async function poll() {
        const free = concurrency - running.size

        if (free <= 0 || types.length === 0 || stopping.signal.aborted) {
            return 0
        }

        const jobs = await store.claimJobs(worker, free, clock.now(), types)

        for (const job of jobs) {
            const task: Promise<void> = run(job).finally(() => running.delete(task))

            running.add(task)
        }

        return jobs.length
    }

    async function idle() {
        await Promise.allSettled([...running])
    }

    async function work() {
        while (!stopping.signal.aborted) {
            let started = 0

            try {
                started = await poll()
            } catch (error) {
                log.error({ err: error }, 'cannot claim jobs; trying again shortly')
            }

            // Busy or nothing to claim: wait for the poll interval, or for a slot to free up.
            if (started === 0 || running.size >= concurrency) {
                await Promise.race([sleep(pollMs, stopping.signal), ...running])
            }
        }
    }

    return {
        poll,
        idle,
        start() {
            loop ??= work()
        },
        async stop(graceMs) {
            stopping.abort()
            await loop
            await Promise.race([idle(), sleep(graceMs, new AbortController().signal)])
        }
    }
}

const DAY_MS = 24 * 60 * 60_000
/** How long finished jobs are kept (.plan/10 §19): done ones a week, dead ones a month, to see why. */
export const JOB_RETENTION = { succeededDays: 7, deadDays: 30 }

/** Deletes finished jobs past their retention, every hour. */
export function jobRetention(store: Pick<RunStore, 'pruneJobs'>): ScheduledTask {
    return {
        name: 'job.retention',
        everyMs: 60 * 60_000,
        async run(now) {
            await store.pruneJobs({
                succeeded: new Date(now.getTime() - JOB_RETENTION.succeededDays * DAY_MS),
                dead: new Date(now.getTime() - JOB_RETENTION.deadDays * DAY_MS)
            })
        }
    }
}
