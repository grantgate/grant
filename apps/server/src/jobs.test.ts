// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConnectorError } from '@grantgate/connector-sdk'
import { uuidv7Generator } from '@grantgate/core'
import { type JobRow, type NewJob, openSqlite, type Store } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
    backoff,
    createJobRunner,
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
        expect(failureOf(new PermanentJobError('invalid_payload', 'No connection'))).toEqual({
            code: 'invalid_payload',
            message: 'No connection',
            retryable: false
        })
    })

    it('reads a timeout as one, and anything else as an internal failure worth another try', () => {
        expect(failureOf(new DOMException('late', 'TimeoutError'), 50_000)).toEqual({
            code: 'timeout',
            message: 'The job did not finish within 50 seconds.',
            retryable: true
        })
        expect(failureOf(new Error('database is locked'))).toEqual({
            code: 'internal',
            message: 'database is locked',
            retryable: true
        })
        expect(failureOf('thrown text')).toMatchObject({ message: 'thrown text' })
        // Cut by code point: never half of a pair, which cannot be stored.
        expect(failureOf(new Error('😀'.repeat(600))).message).toBe('😀'.repeat(500))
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
            type,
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
            lastError: { code: 'internal', message: 'database is locked', retryable: true }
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

        expect(await rowOf(last.id)).toMatchObject({ status: 'dead', lastError: { message: 'still down' } })
        expect(await rowOf(permanent.id)).toMatchObject({
            status: 'dead',
            lastError: { code: 'invalid_payload', retryable: false }
        })
        expect(await rowOf(refused.id)).toMatchObject({ status: 'dead', lastError: { code: 'auth_failed' } })
        expect(warnings.map((item) => item.message)).toEqual(Array(3).fill('a job failed for good'))
    })

    it('fails a job that runs out of time, even one that does not stop when told', async () => {
        const job = await enqueue('stuck', { maxAttempts: 1 })
        let told = false
        const jobs = runner(
            {
                stuck: (_job, { signal }) => {
                    signal.addEventListener('abort', () => {
                        told = true
                    })
                    return new Promise(() => {})
                }
            },
            { timeoutMs: 20 }
        )

        await jobs.poll()
        await jobs.idle()

        expect(told).toBe(true)
        expect(await rowOf(job.id)).toMatchObject({
            status: 'dead',
            lastError: { code: 'timeout', message: 'The job did not finish within 0.02 seconds.' }
        })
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
                    failJob: (...args) => store.failJob(...args)
                }
            }
        )
        const job = await enqueue('work')

        jobs.start()
        await expect.poll(() => done, { timeout: 2000 }).toEqual([job.id])
        await jobs.stop(1000)

        expect(errors).toMatchObject([{ message: 'cannot claim jobs; trying again shortly' }])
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
