// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConnectorError } from '@grantgate/connector-sdk'
import { uuidv7Generator } from '@grantgate/core'
import { type JobRow, type NewJob, openSqlite, type Store } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    backoff,
    createJobRunner,
    DeferJob,
    failureOf,
    type JobHandler,
    type JobRunnerOptions,
    jobRetention,
    MAX_BACKOFF_MS,
    PermanentJobError
} from './jobs.ts'

let now = new Date('2026-12-11T10:00:00Z')
const clock = { now: () => now }
const ids = uuidv7Generator(clock)

describe('backoff', () => {
    it('doubles from 2 s to at most 5 minutes, plus up to a fifth', () => {
        expect(backoff(1, () => 0)).toBe(2000)
        expect(backoff(3, () => 0)).toBe(8000)
        expect(backoff(1, () => 0.5)).toBe(2200)
        expect(backoff(20, () => 0)).toBe(MAX_BACKOFF_MS)
        expect(backoff(20, () => 0.999)).toBeLessThan(MAX_BACKOFF_MS * 1.2)
    })
})

describe('failureOf', () => {
    it('keeps what a connector says may pass, and what may not', () => {
        const options = { sentToProvider: 'no' as const }

        expect(
            failureOf(
                new ConnectorError('unavailable', 'GitHub answered 503', {
                    ...options,
                    retryable: true
                })
            )
        ).toEqual({ code: 'unavailable', message: 'GitHub answered 503', retryable: true })
        expect(
            failureOf(
                new ConnectorError('auth_failed', 'The key was refused', { ...options, retryable: false })
            )
        ).toMatchObject({ code: 'auth_failed', retryable: false })
        // It may have reached the provider: repeating it could repeat what it did.
        expect(
            failureOf(
                new ConnectorError('timeout', 'GitHub did not answer', {
                    sentToProvider: 'unknown',
                    retryable: true
                })
            )
        ).toMatchObject({ code: 'timeout', retryable: false })
        expect(failureOf(new PermanentJobError('invalid_payload', 'No connection'))).toEqual({
            code: 'invalid_payload',
            message: 'No connection',
            retryable: false
        })
    })

    it('names a timeout of the handler’s own, and reads anything else as worth another try', () => {
        expect(failureOf(new DOMException('The request took longer than 5 s.', 'TimeoutError'))).toEqual({
            code: 'timeout',
            message:
                'A request the job made did not answer in time. If it keeps happening, check the network between Grant and the service the job calls.',
            retryable: true
        })
        expect(failureOf(new Error('database is locked'))).toEqual({
            code: 'internal',
            message: expect.stringMatching(/^The job failed unexpectedly\./),
            retryable: true
        })
        // Cut by code point: never half of a pair, which cannot be stored.
        expect(failureOf(new PermanentJobError('x', '😀'.repeat(600))).message).toBe('😀'.repeat(500))
    })
})

describe('job runner', () => {
    let dir: string
    let store: Store
    let warnings: Array<{ fields: object; message: string }>
    let errors: Array<{ fields: object; message: string }>
    const log = {
        warn: (fields: object, message: string) => warnings.push({ fields, message }),
        error: (fields: object, message: string) => errors.push({ fields, message })
    }

    beforeEach(() => {
        now = new Date('2026-12-11T10:00:00Z')
        dir = mkdtempSync(join(tmpdir(), 'grant-jobs-'))
        store = openSqlite(join(dir, 'grant.db'))
        warnings = []
        errors = []
    })

    afterEach(async () => {
        await store.close()
        rmSync(dir, { recursive: true, force: true })
    })

    const enqueue = async (type: string, overrides: Partial<NewJob> = {}) => {
        const job: NewJob = {
            id: ids.next(),
            orgId: ids.next(),
            // The runner is tested with types of its own.
            type: type as NewJob['type'],
            payload: { n: 1 },
            runAt: now,
            ...overrides
        }

        await store.enqueue(job)
        return job
    }

    const runner = (handlers: Record<string, JobHandler>, overrides: Partial<JobRunnerOptions> = {}) =>
        createJobRunner({
            store,
            handlers,
            worker: 'w1',
            concurrency: 4,
            pollMs: 10,
            clock,
            log,
            random: () => 0,
            ...overrides
        })

    const rowOf = async (id: string) => (await store.listJobs()).find((item) => item.id === id) as JobRow

    it('runs the jobs it has handlers for, and leaves the rest queued', async () => {
        const seen: JobRow[] = []
        const mine = await enqueue('connection.health', { payload: { connectionId: 'c1' } })
        const theirs = await enqueue('notify.card')
        const jobs = runner({ 'connection.health': async (job) => void seen.push(job) })

        expect(await jobs.poll()).toBe(1)
        await jobs.idle()

        expect(seen).toMatchObject([{ id: mine.id, payload: { connectionId: 'c1' }, attempts: 1 }])
        expect(await rowOf(mine.id)).toMatchObject({ status: 'succeeded' })
        expect(await rowOf(theirs.id)).toMatchObject({ status: 'pending', attempts: 0 })
        expect(warnings).toEqual([])
    })

    it('tries a failed job again after a backoff, and keeps why it failed', async () => {
        const job = await enqueue('flaky', { maxAttempts: 3 })
        let calls = 0
        const jobs = runner({
            flaky: async () => {
                calls += 1
                throw new Error('database is locked')
            }
        })

        await jobs.poll()
        await jobs.idle()

        expect(await rowOf(job.id)).toMatchObject({
            status: 'pending',
            attempts: 1,
            runAt: new Date(now.getTime() + 2000),
            lastError: { code: 'internal', message: failureOf(new Error()).message, retryable: true }
        })
        expect(warnings).toMatchObject([{ message: 'a job failed and will be tried again' }])

        // Not before its time.
        now = new Date(now.getTime() + 1999)
        expect(await jobs.poll()).toBe(0)
        now = new Date(now.getTime() + 1)
        expect(await jobs.poll()).toBe(1)
        await jobs.idle()

        expect(calls).toBe(2)
        expect(await rowOf(job.id)).toMatchObject({ attempts: 2, runAt: new Date(now.getTime() + 4000) })
    })

    it('gives up on a job out of attempts, or one that will not get better', async () => {
        const last = await enqueue('last', { maxAttempts: 1 })
        const permanent = await enqueue('permanent')
        const refused = await enqueue('refused')
        const jobs = runner({
            last: async () => {
                throw new Error('still down')
            },
            permanent: async () => {
                throw new PermanentJobError('invalid_payload', 'A job names no connection.')
            },
            refused: async () => {
                throw new ConnectorError('auth_failed', 'The key was refused.', {
                    retryable: false,
                    sentToProvider: 'yes'
                })
            }
        })

        expect(await jobs.poll()).toBe(3)
        await jobs.idle()

        expect(await rowOf(last.id)).toMatchObject({ status: 'dead', lastError: { code: 'internal' } })
        expect(await rowOf(permanent.id)).toMatchObject({
            status: 'dead',
            lastError: { code: 'invalid_payload', retryable: false }
        })
        expect(await rowOf(refused.id)).toMatchObject({ status: 'dead', lastError: { code: 'auth_failed' } })
        expect(warnings.map((item) => item.message)).toEqual(Array(3).fill('a job failed for good'))
    })

    it('fails a job that runs out of time, and tries it again only once its claim would have lapsed', async () => {
        const job = await enqueue('slow', { maxAttempts: 3 })
        let told = false
        const jobs = runner(
            {
                slow: (_job, { signal }) =>
                    new Promise((_, reject) => {
                        signal.addEventListener('abort', () => {
                            told = true
                            reject(signal.reason)
                        })
                    })
            },
            { timeoutMs: 20 }
        )

        await jobs.poll()
        await jobs.idle()

        expect(told).toBe(true)
        expect(await rowOf(job.id)).toMatchObject({
            status: 'pending',
            // Claimed at `now`: its claim would lapse 60 s later, and the backoff comes after that.
            runAt: new Date(now.getTime() + 60_000 + 2000),
            lastError: { code: 'timeout', message: 'The job did not finish within 0.02 seconds.' }
        })
    })

    it('keeps the claim and slot of a job out of time until its handler stops, and counts it done if it is', async () => {
        const late = await enqueue('late', { maxAttempts: 3, dedupeKey: 'conn:c1:health' })
        const next = await enqueue('next')
        let release = () => {}
        let told = false
        const jobs = runner(
            {
                // Told to stop, it does not; it finishes later.
                late: (_job, { signal }) =>
                    new Promise<void>((resolve) => {
                        signal.addEventListener('abort', () => {
                            told = true
                        })
                        release = resolve
                    }),
                next: async () => {}
            },
            { timeoutMs: 20, concurrency: 1 }
        )

        expect(await jobs.poll()).toBe(1)
        await expect.poll(() => told).toBe(true)
        // Still its claim, and its dedupe key: nothing queues or runs it again beside itself.
        expect(await rowOf(late.id)).toMatchObject({ status: 'running', lastError: null })
        expect(
            await store.enqueue({
                id: ids.next(),
                orgId: null,
                type: 'late' as NewJob['type'],
                payload: {},
                runAt: now,
                dedupeKey: 'conn:c1:health'
            })
        ).toBe(false)
        expect(await jobs.poll()).toBe(0)

        release()
        await jobs.idle()
        // Done late is done: not run again.
        expect(await rowOf(late.id)).toMatchObject({ status: 'succeeded', lastError: null })
        expect(await jobs.poll()).toBe(1)
        await jobs.idle()
        expect(await rowOf(next.id)).toMatchObject({ status: 'succeeded' })
    })

    it('records a timeout once the claim lapses with the handler still going, and keeps its slot', async () => {
        const stuck = await enqueue('stuck', { maxAttempts: 3 })
        let release = () => {}
        const jobs = runner(
            {
                stuck: () =>
                    new Promise<void>((resolve) => {
                        release = resolve
                    })
            },
            { timeoutMs: 20, lockMs: 60, concurrency: 1 }
        )

        await jobs.poll()
        await expect.poll(async () => (await rowOf(stuck.id)).status).toBe('pending')
        expect(await rowOf(stuck.id)).toMatchObject({
            runAt: new Date(now.getTime() + 60 + 2000),
            lastError: { code: 'timeout', message: 'The job did not finish within 0.02 seconds.' }
        })
        expect(await jobs.poll()).toBe(0)

        release()
        await jobs.idle()
        // Its claim was given up: finishing now records nothing more.
        expect(await rowOf(stuck.id)).toMatchObject({ status: 'pending', lastError: { code: 'timeout' } })
    })

    it('records a failure of the handler’s own after its time as that failure', async () => {
        const job = await enqueue('refused', { maxAttempts: 3 })
        const jobs = runner(
            {
                refused: (_job, { signal }) =>
                    new Promise((_, reject) => {
                        signal.addEventListener('abort', () =>
                            setTimeout(
                                () => reject(new PermanentJobError('invalid_payload', 'No such run.')),
                                5
                            )
                        )
                    })
            },
            { timeoutMs: 20 }
        )

        await jobs.poll()
        await jobs.idle()

        expect(await rowOf(job.id)).toMatchObject({
            status: 'dead',
            lastError: { code: 'invalid_payload', retryable: false }
        })
    })

    it('reads a request the handler cancelled as told as a stop, not as its own failure', async () => {
        const job = await enqueue('fetching', { maxAttempts: 3 })
        const jobs = runner(
            {
                fetching: (_job, { signal }) =>
                    new Promise((_, reject) => {
                        signal.addEventListener('abort', () =>
                            reject(
                                new ConnectorError('cancelled', 'The request was cancelled.', {
                                    retryable: false,
                                    sentToProvider: 'unknown'
                                })
                            )
                        )
                    })
            },
            { timeoutMs: 20 }
        )

        await jobs.poll()
        await jobs.idle()

        expect(await rowOf(job.id)).toMatchObject({ status: 'pending', lastError: { code: 'timeout' } })
    })

    it('puts a job that waits on something else back without using up an attempt', async () => {
        const job = await enqueue('waiting', { maxAttempts: 1 })
        const jobs = runner({
            waiting: async () => {
                throw new DeferJob(new Date(now.getTime() + 5000), 'Another job holds the card.')
            }
        })

        await jobs.poll()
        await jobs.idle()

        expect(await rowOf(job.id)).toMatchObject({
            status: 'pending',
            attempts: 0,
            runAt: new Date(now.getTime() + 5000),
            lastError: null
        })
        expect(warnings).toEqual([])
    })

    it('puts a job that waits on something else back even when its time ran out on the way', async () => {
        const job = await enqueue('waiting', { maxAttempts: 1 })
        const jobs = runner(
            {
                waiting: (_job, { signal }) =>
                    new Promise((_, reject) => {
                        signal.addEventListener('abort', () =>
                            setTimeout(
                                () =>
                                    reject(
                                        new DeferJob(
                                            new Date(now.getTime() + 5000),
                                            'Another job holds the card.'
                                        )
                                    ),
                                5
                            )
                        )
                    })
            },
            // The claim outlasts the handler by far, however slow a loaded machine runs the timers.
            { timeoutMs: 20, lockMs: 2000 }
        )

        await jobs.poll()
        await jobs.idle()

        expect(await rowOf(job.id)).toMatchObject({
            status: 'pending',
            attempts: 0,
            runAt: new Date(now.getTime() + 5000),
            lastError: null
        })
    })

    it('says so when a waiting job cannot be put back because its claim lapsed', async () => {
        await enqueue('waiting')
        const jobs = runner(
            {
                waiting: async () => {
                    throw new DeferJob(new Date(now.getTime() + 5000), 'Another job holds the card.')
                }
            },
            {
                store: {
                    claimJobs: (...args) => store.claimJobs(...args),
                    completeJob: (...args) => store.completeJob(...args),
                    failJob: (...args) => store.failJob(...args),
                    deferJob: async () => false
                }
            }
        )

        await jobs.poll()
        await jobs.idle()
        expect(warnings).toMatchObject([{ message: expect.stringMatching(/could not be put back/) }])
    })

    it('waits as long as the provider asked before trying a job again', async () => {
        const job = await enqueue('limited', { maxAttempts: 3 })
        const jobs = runner({
            limited: async () => {
                throw new ConnectorError('rate_limited', 'GitHub asked to wait.', {
                    retryable: true,
                    sentToProvider: 'yes',
                    retryAfterMs: 120_000
                })
            }
        })

        await jobs.poll()
        await jobs.idle()

        expect(await rowOf(job.id)).toMatchObject({
            status: 'pending',
            runAt: new Date(now.getTime() + 120_000),
            lastError: { code: 'rate_limited' }
        })
    })

    it('does not run a finished job again when recording that it finished fails for a moment', async () => {
        const job = await enqueue('once')
        let calls = 0
        let refusals = 1
        const jobs = runner(
            {
                once: async () => {
                    calls += 1
                }
            },
            {
                store: {
                    claimJobs: (...args) => store.claimJobs(...args),
                    completeJob: (...args) => {
                        if (refusals > 0) {
                            refusals -= 1
                            return Promise.reject(new Error('connection terminated'))
                        }

                        return store.completeJob(...args)
                    },
                    failJob: (...args) => store.failJob(...args),
                    deferJob: (...args) => store.deferJob(...args)
                }
            }
        )

        await jobs.poll()
        await jobs.idle()

        expect(calls).toBe(1)
        expect(await rowOf(job.id)).toMatchObject({ status: 'succeeded', lastError: null })
        expect(warnings).toEqual([])
    })

    it('leaves a finished job to its claim when its finish cannot be recorded at all', async () => {
        const job = await enqueue('once')
        const jobs = runner(
            { once: async () => {} },
            {
                store: {
                    claimJobs: (...args) => store.claimJobs(...args),
                    completeJob: () => Promise.reject(new Error('connection terminated')),
                    failJob: (...args) => store.failJob(...args),
                    deferJob: (...args) => store.deferJob(...args)
                }
            }
        )

        await jobs.poll()
        await jobs.idle()

        expect(await rowOf(job.id)).toMatchObject({ status: 'running', lastError: null })
        expect(errors).toMatchObject([{ message: expect.stringMatching(/could not be recorded/) }])
        expect(warnings).toEqual([])
    })

    it('runs no more jobs at once than it may', async () => {
        for (let index = 0; index < 3; index += 1) {
            await enqueue('slow')
        }

        let release = () => {}
        const held = new Promise<void>((resolve) => {
            release = resolve
        })
        let active = 0
        let most = 0
        const jobs = runner(
            {
                slow: async () => {
                    active += 1
                    most = Math.max(most, active)
                    await held
                    active -= 1
                }
            },
            { concurrency: 2 }
        )

        expect(await jobs.poll()).toBe(2)
        expect(await jobs.poll()).toBe(0)
        release()
        await jobs.idle()
        expect(await jobs.poll()).toBe(1)
        await jobs.idle()

        expect(most).toBe(2)
        expect((await store.listJobs()).every((item) => item.status === 'succeeded')).toBe(true)
    })

    it('says so when a job finishes after its claim was taken over', async () => {
        const job = await enqueue('late')
        const jobs = runner({
            late: async () => {
                // The claim lapsed, and another worker took the job.
                now = new Date(now.getTime() + 61_000)
                await store.claimJobs('w2', 10, now, ['late'])
            }
        })

        await jobs.poll()
        await jobs.idle()

        expect(warnings).toMatchObject([
            { fields: { jobId: job.id }, message: expect.stringMatching(/after its claim lapsed/) }
        ])
        expect(await rowOf(job.id)).toMatchObject({ status: 'running', attempts: 2 })
    })

    it('logs a job whose last attempt never came back', async () => {
        const job = await enqueue('lapsed', { maxAttempts: 1 })
        await store.claimJobs('gone', 1, now, ['lapsed'])
        now = new Date(now.getTime() + 61_000)

        await runner({ lapsed: async () => {} }).poll()

        expect(errors).toEqual([
            {
                fields: expect.objectContaining({
                    jobId: job.id,
                    type: 'lapsed',
                    attempts: 1,
                    code: 'claim_lapsed'
                }),
                message: 'a job failed for good: its last attempt never reported back'
            }
        ])
        expect(await rowOf(job.id)).toMatchObject({ status: 'dead' })
    })

    it('keeps polling until stopped, and lets running jobs finish', async () => {
        const done: string[] = []
        const jobs = runner({
            work: async (job) => {
                await new Promise((resolve) => setTimeout(resolve, 20))
                done.push(job.id)
            }
        })

        jobs.start()
        const first = await enqueue('work')
        const second = await enqueue('work')

        await expect.poll(() => done.length, { timeout: 2000 }).toBe(2)
        const third = await enqueue('work')

        await expect.poll(() => done.length, { timeout: 2000 }).toBe(3)
        await jobs.stop(1000)
        expect(done.sort()).toEqual([first.id, second.id, third.id].sort())

        // Stopped: nothing more is claimed.
        const after = await enqueue('work')

        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(await rowOf(after.id)).toMatchObject({ status: 'pending' })
    })

    it('keeps going when the queue cannot be read for a while', async () => {
        let fail = true
        const done: string[] = []
        const jobs = runner(
            { work: async (job) => void done.push(job.id) },
            {
                store: {
                    ...store,
                    claimJobs: (...args) => {
                        if (fail) {
                            fail = false
                            return Promise.reject(new Error('database is locked'))
                        }

                        return store.claimJobs(...args)
                    },
                    completeJob: (...args) => store.completeJob(...args),
                    failJob: (...args) => store.failJob(...args),
                    deferJob: (...args) => store.deferJob(...args)
                }
            }
        )
        const job = await enqueue('work')

        jobs.start()
        await expect.poll(() => done, { timeout: 2000 }).toEqual([job.id])
        await jobs.stop(1000)

        expect(errors).toMatchObject([{ message: 'cannot claim jobs; trying again shortly' }])
    })

    it('stops within its grace period even while a claim hangs, and tells running jobs to stop after it', async () => {
        const job = await enqueue('long', { maxAttempts: 3 })
        let claims = 0
        const jobs = runner(
            {
                long: (_job, { signal }) =>
                    new Promise((_, reject) => {
                        signal.addEventListener('abort', () => reject(signal.reason))
                    })
            },
            {
                store: {
                    // The first claim gets the job; the next never answers (a database gone quiet).
                    claimJobs: (...args) =>
                        claims++ === 0 ? store.claimJobs(...args) : new Promise(() => {}),
                    completeJob: (...args) => store.completeJob(...args),
                    failJob: (...args) => store.failJob(...args),
                    deferJob: (...args) => store.deferJob(...args)
                }
            }
        )

        jobs.start()
        await expect.poll(async () => (await rowOf(job.id)).status).toBe('running')
        // Resolves at all only because the grace period bounds the wait for the hung claim.
        await jobs.stop(50)

        expect(await rowOf(job.id)).toMatchObject({
            status: 'pending',
            lastError: { code: 'stopped', message: 'The server stopped before the job finished.' }
        })
    })

    it('stops at once when stopped while claiming, without waiting out the poll interval', async () => {
        let answer: (jobs: JobRow[]) => void = () => {}
        let claims = 0
        const jobs = runner(
            {},
            {
                handlers: { work: async () => {} },
                pollMs: 600_000,
                store: {
                    claimJobs: () => {
                        claims += 1
                        return new Promise<JobRow[]>((resolve) => {
                            answer = resolve
                        })
                    },
                    completeJob: (...args) => store.completeJob(...args),
                    failJob: (...args) => store.failJob(...args),
                    deferJob: (...args) => store.deferJob(...args)
                }
            }
        )

        jobs.start()
        await expect.poll(() => claims).toBe(1)
        const stopped = jobs.stop(600_000)

        answer([])
        // Within the test's own time limit: neither the poll interval nor the grace period is waited out.
        await stopped
        expect(claims).toBe(1)
    })

    it('leaves no waits behind while jobs come and go', async () => {
        for (let index = 0; index < 40; index += 1) {
            await enqueue('quick')
        }

        const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length
        const before = timers()
        const jobs = runner({ quick: async () => {} }, { concurrency: 1, pollMs: 5000 })

        jobs.start()
        await expect
            .poll(async () => (await store.listJobs()).filter((job) => job.status === 'succeeded').length)
            .toBe(40)

        // A wait cut short by a job is cancelled, timer and listener: only the one under way remains.
        expect(timers() - before).toBeLessThanOrEqual(2)
        await jobs.stop(1000)
    })
})

describe('stopping the job runner', () => {
    it('leaves no timer behind when nothing is running', async () => {
        vi.useFakeTimers()

        try {
            const jobs = createJobRunner({
                store: {
                    claimJobs: async () => [],
                    completeJob: async () => true,
                    failJob: async () => true,
                    deferJob: async () => true
                },
                handlers: {},
                worker: 'w1',
                concurrency: 1,
                pollMs: 10,
                clock,
                log: { warn: () => {}, error: () => {} }
            })

            await jobs.stop(20_000)
            expect(vi.getTimerCount()).toBe(0)
        } finally {
            vi.useRealTimers()
        }
    })
})

describe('job retention', () => {
    it('deletes jobs done a week ago and dead a month ago', async () => {
        const asked: Array<{ succeeded: Date; dead: Date }> = []

        await jobRetention({
            pruneJobs: async (before) => {
                asked.push(before)
                return 0
            }
        }).run(new Date('2026-12-31T00:00:00Z'))

        expect(asked).toEqual([
            { succeeded: new Date('2026-12-24T00:00:00Z'), dead: new Date('2026-12-01T00:00:00Z') }
        ])
    })
})
