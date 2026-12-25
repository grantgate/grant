// SPDX-License-Identifier: Apache-2.0
// The job runner (09 §8.3): claims the jobs it has handlers for, a few at a time, runs each within its claim,
// and records how it went. A failure that may pass is tried again later, with backoff; one that will not, or
// a job out of attempts, is dead. Jobs of types without a handler stay queued for the code that will run them.

import { ConnectorError } from '@grantgate/connector-sdk'
import type { Clock } from '@grantgate/core'
import { type JobClaim, type JobFailure, type JobRow, LOCK_SECONDS, type RunStore } from '@grantgate/db'
import { errorFields, GrantError, logFields, withCode } from './error-text.ts'
import type { ScheduledTask } from './scheduler.ts'

export interface JobContext {
    /** Aborted when the job runs out of time: stop, so its claim is not taken over mid-way. */
    signal: AbortSignal
}

export type JobHandler = (job: JobRow, context: JobContext) => Promise<void>

/** A failure that trying again will not fix: the job is dead at once, whatever attempts it has left. */
export class PermanentJobError extends GrantError {
    readonly code: string

    /** `message` is stored on the job: no text of another error, which goes as `cause` for its class. */
    constructor(code: string, message: string, cause?: unknown) {
        super(message, { cause })
        this.name = 'PermanentJobError'
        this.code = code
    }
}

/**
 * Not a failure: the job waits on something else (a card another job holds) and runs again at `until`,
 * without using up an attempt.
 */
export class DeferJob extends GrantError {
    readonly until: Date

    constructor(until: Date, reason: string) {
        super(reason)
        this.name = 'DeferJob'
        this.until = until
    }
}

export interface JobLog {
    warn(fields: object, message: string): void
    error(fields: object, message: string): void
}

export interface JobRunnerOptions {
    store: Pick<RunStore, 'claimJobs' | 'completeJob' | 'failJob' | 'deferJob'>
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
    /** How long a claim holds a job; LOCK_SECONDS unless a test needs less. */
    lockMs?: number
}

/**
 * A job's time, short of its claim, so it fails here before another worker may take it over. A claim's end
 * is reckoned with the claiming worker's clock and read with the others': the workers' clocks must agree
 * within the 15 s between the two (NTP keeps them far closer).
 */
export const JOB_TIMEOUT_MS = (LOCK_SECONDS - 15) * 1000
/** Recording that a job finished is tried this many times before its claim is left to lapse. */
const COMPLETE_ATTEMPTS = 3
const COMPLETE_RETRY_MS = 200
/** The longest wait before a retry (09 §8.3). */
export const MAX_BACKOFF_MS = 5 * 60_000

/** `min(2^attempts × 1 s, 5 min)`, plus up to 20% so retries of many jobs do not arrive together. */
export function backoff(attempts: number, random: () => number): number {
    const base = Math.min(2 ** attempts * 1000, MAX_BACKOFF_MS)

    return Math.round(base * (1 + 0.2 * random()))
}

const MAX_MESSAGE = 500

const cutShort = (text: string) => Array.from(text).slice(0, MAX_MESSAGE).join('')

const UNEXPECTED =
    'The job failed unexpectedly. If it keeps failing, find it by its id in the server log and check the database and the connection it uses.'

/**
 * What is kept of a failure: a code, a message cut short, and whether trying again may help. A connector
 * call that may have reached the provider (`sentToProvider: 'unknown'`) is not tried again: repeating a
 * side effect, such as starting a workflow, is worse than a retry missed (11 D-11.13). The message is kept
 * only when Grant wrote it; any other failure gets a fixed one.
 */
export function failureOf(error: unknown): JobFailure {
    const message = cutShort(
        error instanceof ConnectorError || error instanceof GrantError
            ? error.message
            : withCode(UNEXPECTED, error)
    )

    if (error instanceof PermanentJobError) {
        return { code: error.code, message, retryable: false }
    }

    if (error instanceof ConnectorError) {
        return {
            code: error.code,
            message,
            retryable: error.options.retryable && error.options.sentToProvider !== 'unknown'
        }
    }

    if (error instanceof DOMException && error.name === 'TimeoutError') {
        // A timeout of the handler's own, such as a request's: not the job's, which run() reports itself.
        return {
            code: 'timeout',
            message:
                'A request the job made did not answer in time. If it keeps happening, check the network between Grant and the service the job calls.',
            retryable: true
        }
    }

    return { code: 'internal', message, retryable: true }
}

/** The handler stopped because its signal said so: with the signal's reason, or a request it cancelled. */
const stoppedAsTold = (reason: unknown, signal: AbortSignal) =>
    reason === signal.reason || (reason instanceof ConnectorError && reason.code === 'cancelled')

/** How long a provider asked to wait before the next try (a 429's Retry-After), if it did. */
const retryAfterOf = (error: unknown) =>
    error instanceof ConnectorError ? (error.options.retryAfterMs ?? 0) : 0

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
     * Stops claiming, and gives the jobs running `graceMs` to finish, the wait for a claim under way
     * included. Then it tells the ones left to stop (their signal), and waits a moment for them to record
     * that; a job whose failure is not recorded is claimed again once its claim lapses.
     */
    stop(graceMs: number): Promise<void>
}

/** After the grace period, how long jobs told to stop get to record that they did. */
const HALT_WAIT_MS = 2000

export function createJobRunner(options: JobRunnerOptions): JobRunner {
    const { store, handlers, worker, concurrency, pollMs, clock, log } = options
    const random = options.random ?? Math.random
    const timeoutMs = options.timeoutMs ?? JOB_TIMEOUT_MS
    const lockMs = options.lockMs ?? LOCK_SECONDS * 1000
    const types = Object.keys(handlers)
    const running = new Set<Promise<void>>()
    const stopping = new AbortController()
    /** Aborted when the grace period of a stop is over: every running job's signal follows it. */
    const halting = new AbortController()
    let loop: Promise<void> | undefined

    /** Records the outcome of a finished attempt, trying the write again a few times: the work is done. */
    async function complete(job: JobRow, claim: JobClaim) {
        for (let attempt = 1; ; attempt += 1) {
            try {
                if (!(await store.completeJob(claim, clock.now()))) {
                    log.warn(
                        { jobId: job.id, type: job.type },
                        'a job finished after its claim lapsed; another worker may have run it again'
                    )
                }
                return
            } catch (error) {
                if (attempt >= COMPLETE_ATTEMPTS) {
                    log.error(
                        { ...logFields(error), jobId: job.id, type: job.type },
                        'a job finished but that could not be recorded; it runs again once its claim lapses'
                    )
                    return
                }

                await wait(COMPLETE_RETRY_MS * attempt)
            }
        }
    }

    /**
     * Records a failed attempt; a retry waits for `earliest` and whatever the provider asked for. `thrown`
     * is what failed, when something was thrown.
     */
    async function fail(
        job: JobRow,
        claim: JobClaim,
        failure: JobFailure,
        earliest: number,
        thrown?: unknown
    ) {
        const now = clock.now().getTime()
        const retryAt =
            failure.retryable && job.attempts < job.maxAttempts
                ? new Date(
                      Math.max(now, earliest) + Math.max(backoff(job.attempts, random), retryAfterOf(thrown))
                  )
                : null

        log.warn(
            {
                jobId: job.id,
                type: job.type,
                attempts: job.attempts,
                ...failure,
                ...(thrown !== undefined && { thrown: errorFields(thrown) }),
                retryAt
            },
            retryAt ? 'a job failed and will be tried again' : 'a job failed for good'
        )

        try {
            await store.failJob(claim, failure, retryAt, clock.now())
        } catch (recordError) {
            log.error(
                { ...logFields(recordError), jobId: job.id, type: job.type },
                'cannot record a job failure; the job is claimed again once its claim lapses'
            )
        }
    }

    async function defer(job: JobRow, claim: JobClaim, deferral: DeferJob) {
        try {
            if (!(await store.deferJob(claim, deferral.until, clock.now()))) {
                log.warn(
                    { jobId: job.id, type: job.type },
                    'a waiting job could not be put back: its claim lapsed and another worker may have it'
                )
            }
        } catch (error) {
            log.error(
                { ...logFields(error), jobId: job.id, type: job.type },
                'cannot put a waiting job back; it is claimed again once its claim lapses'
            )
        }
    }

    async function run(job: JobRow) {
        const claim: JobClaim = { id: job.id, worker, attempts: job.attempts }
        // When the claim lapses, as stored (the Clock, which wrote locked_until), for the retry time; and how
        // long that is from here, as waited (timers), so the two time sources are never mixed.
        const lapsesAt = clock.now().getTime() + lockMs
        const claimedAt = performance.now()
        const timeout = AbortSignal.timeout(timeoutMs)
        const signal = AbortSignal.any([timeout, halting.signal])
        const handler = handlers[job.type]
        const handled = handler
            ? Promise.resolve().then(() => handler(job, { signal }))
            : Promise.reject(
                  new PermanentJobError('no_handler', `This server has no handler for ${job.type} jobs.`)
              )

        try {
            await Promise.race([handled, abortedBy(signal)])
        } catch (error) {
            if (!signal.aborted) {
                if (error instanceof DeferJob) {
                    await defer(job, claim, error)
                } else {
                    await fail(job, claim, failureOf(error), 0, error)
                }

                return
            }

            // Out of time, or the server is stopping. The claim is kept (and with it the job's dedupe key)
            // until the handler stops or the claim lapses, so the job never runs beside itself, here or
            // elsewhere; the slot stays taken until the handler stops, so this worker never runs more than its
            // concurrency. What the handler then did is what is recorded: done late is done, a failure of
            // its own is that failure, and stopping as told (or never) is a timeout or a stop, retried no
            // sooner than the claim would have lapsed.
            const outcome = handled.then(
                () => ({ done: true as const }),
                (reason: unknown) => ({ done: false as const, reason })
            )
            const result = await Promise.race([
                outcome,
                wait(Math.max(0, lockMs - (performance.now() - claimedAt))).then(() => undefined)
            ])

            if (result?.done) {
                await complete(job, claim)
            } else if (result && result.reason instanceof DeferJob) {
                // It waits on something else: not a failure, though its time ran out on the way.
                await defer(
                    job,
                    claim,
                    new DeferJob(
                        new Date(Math.max(result.reason.until.getTime(), lapsesAt)),
                        result.reason.message
                    )
                )
            } else if (result && !stoppedAsTold(result.reason, signal)) {
                await fail(job, claim, failureOf(result.reason), lapsesAt, result.reason)
            } else {
                await fail(
                    job,
                    claim,
                    timeout.aborted
                        ? {
                              code: 'timeout',
                              message: `The job did not finish within ${timeoutMs / 1000} seconds.`,
                              retryable: true
                          }
                        : {
                              code: 'stopped',
                              message: 'The server stopped before the job finished.',
                              retryable: true
                          },
                    lapsesAt
                )
            }

            await outcome
            return
        }

        await complete(job, claim)
    }

    async function poll() {
        const free = concurrency - running.size

        if (free <= 0 || types.length === 0 || stopping.signal.aborted) {
            return 0
        }

        const jobs = await store.claimJobs(worker, free, clock.now(), types, (dead) => {
            // No handler of theirs comes back to say it: this line is all there is.
            for (const job of dead) {
                log.error(
                    { jobId: job.id, type: job.type, attempts: job.attempts, ...job.lastError },
                    'a job failed for good: its last attempt never reported back'
                )
            }
        })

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
                log.error(logFields(error), 'cannot claim jobs; trying again shortly')
            }

            // Busy or nothing to claim: wait for the poll interval, or for a slot to free up. The wait is
            // cancelled when a job wins, so no timer or listener is left behind each time round.
            // Stopped while claiming: do not start a wait that nothing would cut short.
            if ((started === 0 || running.size >= concurrency) && !stopping.signal.aborted) {
                const woken = new AbortController()
                const wake = () => woken.abort()

                stopping.signal.addEventListener('abort', wake, { once: true })
                await Promise.race([sleep(pollMs, woken.signal), ...running])
                woken.abort()
                stopping.signal.removeEventListener('abort', wake)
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

            // One grace period for all of it: a claim under way, and the jobs running. Its timer is cleared
            // as soon as they are done, so it does not hold the process open.
            const done = new AbortController()

            await Promise.race([
                (async () => {
                    await loop
                    await idle()
                })().then(() => done.abort()),
                sleep(graceMs, done.signal)
            ])

            if (!done.signal.aborted) {
                done.abort()
                halting.abort(new DOMException('The server is stopping.', 'AbortError'))
                await Promise.race([idle(), wait(HALT_WAIT_MS)])
            }
        }
    }
}

/** A plain wait that does not hold the process open. */
export function wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms).unref())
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
