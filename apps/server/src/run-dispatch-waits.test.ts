// SPDX-License-Identifier: Apache-2.0
// When a run.dispatch job waits, and when it stops waiting.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { answer, exec, ids, setUp, start, store, tearDown } from './run-decision.fixtures.ts'
import {
    deliver,
    eventsOf,
    github,
    handlerWith,
    job,
    queueClock,
    queuedFor,
    redeliver,
    run,
    sends,
    startProviders
} from './run-dispatch-job.fixtures.ts'
import { SEND_WITHIN_MS } from './run-dispatch-preflight.ts'

beforeEach(async () => {
    await setUp()
    await startProviders()
})
afterEach(tearDown)

const succeeded = { status: 'succeeded', attempts: 1, lastError: null }
/** Waiting to be delivered again, without an attempt used. */
const deferred = { status: 'pending', attempts: 0, lastError: null }
const waitOf = async () => (await job()).runAt.getTime() - queueClock.now().getTime()
const pastDue = (ms: number) => exec('UPDATE run SET updated_at = ?', new Date(Date.now() - ms).toISOString())
const failing = (method: 'getRunAdmission' | 'getRunDetail' | 'getRunPeople') => ({
    store: {
        ...store,
        [method]: async () => {
            throw new Error('database is down')
        }
    }
})

describe('a run that moves while it is judged', () => {
    it('is judged a few times, then left for later', async () => {
        const runId = await queuedFor('github')
        let judged = 0
        const getDispatchState = async () => {
            judged++
            return undefined
        }

        await deliver({ store: { ...store, getDispatchState } })

        expect(judged).toBe(3)
        expect(await job()).toMatchObject(deferred)
        expect(await waitOf()).toBeGreaterThan(4_000)
        expect(await run(runId)).toMatchObject({ status: 'queued', version: 1 })
        expect(await eventsOf(runId)).not.toContainEqual(['dispatch_attempt', expect.anything()])
    })

    it.each(['claim', 'request'] as const)('is judged again when the %s finds it moved', async (where) => {
        const runId = await queuedFor('github')
        let moved = false
        const override =
            where === 'claim'
                ? {
                      // The evidence no longer held when the claim was written.
                      transition: async (change: Parameters<typeof store.transition>[0]) => {
                          if (!moved && change.evidence) {
                              moved = true
                              return false
                          }
                          return store.transition(change)
                      }
                  }
                : {
                      getRunPeople: async (...args: Parameters<typeof store.getRunPeople>) => {
                          if (!moved) {
                              moved = true
                              return undefined
                          }
                          return store.getRunPeople(...args)
                      }
                  }

        await deliver({ store: { ...store, ...override } })

        expect(moved).toBe(true)
        expect(sends('github')).toBe(1)
        expect(await run(runId)).toMatchObject({ status: 'running' })
    })
})

describe('a job that runs out of time before the claim', () => {
    it('is charged the attempt, and leaves the run as it is', async () => {
        const runId = await queuedFor('github')
        // The job's time runs out when the test says so, not when a timer does.
        const time = new AbortController()
        const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(time.signal)
        const getRunPeople = async (...args: Parameters<typeof store.getRunPeople>) => {
            time.abort(new DOMException('The operation timed out.', 'TimeoutError'))
            return store.getRunPeople(...args)
        }

        await deliver({ store: { ...store, getRunPeople } })
        timeout.mockRestore()

        expect(await job()).toMatchObject({ status: 'pending', attempts: 1, lastError: { code: 'timeout' } })
        expect(await run(runId)).toMatchObject({ status: 'queued', version: 1 })
        expect(sends('github')).toBe(0)
    })
})

describe('a run that cannot be judged', () => {
    it.each(['getRunAdmission', 'getRunPeople'] as const)(
        'waits while %s fails, without using an attempt',
        async (method) => {
            const runId = await queuedFor('github')

            await deliver(failing(method))

            expect(await job()).toMatchObject(deferred)
            expect(await run(runId)).toMatchObject({ status: 'queued', version: 1 })
            redeliver()
            await deliver()
            expect(sends('github')).toBe(1)
        }
    )

    it.each([
        ['until it may be asked again', 2, 2],
        ['no longer than it ever waits', 30, 5]
    ])('waits %s', async (_case, ahead, minutes) => {
        await queuedFor('github')
        const retryNotBeforeMs = Date.now() + ahead * 60_000
        exec('UPDATE run SET executor_state = ?', JSON.stringify({ retryNotBeforeMs }))

        await deliver(failing('getRunAdmission'))

        expect(await job()).toMatchObject(deferred)
        expect(await waitOf()).toBeGreaterThan(minutes * 60_000 - 5_000)
        expect(await waitOf()).toBeLessThanOrEqual(minutes * 60_000)
    })

    it('waits longer the longer it has waited', async () => {
        await queuedFor('github')
        pastDue(12 * 60_000)

        await deliver(failing('getRunAdmission'))

        expect(await waitOf()).toBeGreaterThan(2 * 60_000)
        expect(await waitOf()).toBeLessThanOrEqual(5 * 60_000)
    })

    it('is ended as never sent after an hour, so that its lock is released', async () => {
        const runId = await queuedFor('github')
        pastDue(SEND_WITHIN_MS)

        await deliver(failing('getRunAdmission'))

        expect(await job()).toMatchObject(succeeded)
        expect(await run(runId)).toMatchObject({
            status: 'dispatch_failed',
            callbackTokenHash: null,
            result: { error: { code: 'dispatch_not_judged' } }
        })
        expect(sends('github')).toBe(0)
    })

    it('counts the hour from when its provider may be asked again', async () => {
        const runId = await queuedFor('github')
        pastDue(3 * SEND_WITHIN_MS)
        exec('UPDATE run SET executor_state = ?', JSON.stringify({ retryNotBeforeMs: Date.now() - 60_000 }))

        await deliver(failing('getRunAdmission'))

        expect(await job()).toMatchObject(deferred)
        expect(await run(runId)).toMatchObject({ status: 'queued' })
    })

    it('waits on while the run cannot even be read', async () => {
        await queuedFor('github')
        pastDue(SEND_WITHIN_MS)

        await deliver(failing('getRunDetail'))

        expect(await job()).toMatchObject(deferred)
        expect(await waitOf()).toBeGreaterThan(50_000)
    })
})

describe('a run that waited too long to be sent', () => {
    const expired = { status: 'dispatch_failed', result: { error: { code: 'dispatch_expired' } } }

    it('is ended and never sent, such as one queued before this handler was there', async () => {
        const runId = await queuedFor('github')
        const then = new Date(Date.now() - 3 * 24 * 60 * 60_000).toISOString()
        exec(
            'UPDATE run SET created_at = ?, queued_at = ?, dispatch_at = ?, updated_at = ?',
            ...[then, then, then, then]
        )

        expect(await answer(start())).toMatchObject({ http: 409, code: 'run.lock_conflict' })

        await deliver()

        expect(await job()).toMatchObject(succeeded)
        expect(await run(runId)).toMatchObject({ ...expired, callbackTokenHash: null })
        expect(sends('github')).toBe(0)
        // Its lock went with it, and the person can ask again.
        expect(await answer(start())).toMatchObject({ http: 201 })
    })

    const asksFor = async (seconds: number) => {
        const runId = await queuedFor('github')
        github.failNext('dispatch', { status: 429, headers: { 'retry-after': String(seconds) } })
        await deliver()
        expect(sends('github')).toBe(1)
        return runId
    }

    it('waits out a provider that asks for an hour', async () => {
        const runId = await asksFor(3600)

        expect(await job()).toMatchObject(deferred)
        expect(await waitOf()).toBeGreaterThan(59 * 60_000)
        expect(await run(runId)).toMatchObject({ status: 'queued' })
    })

    it('is ended at once when its provider asks for two hours', async () => {
        const runId = await asksFor(7200)

        expect(await job()).toMatchObject(succeeded)
        expect(await run(runId)).toMatchObject(expired)
    })
})

describe('the last claim a job gets', () => {
    const spent = () => exec('UPDATE job SET attempts = max_attempts - 1')

    it('ends a run still unsent rather than leave it locked with no job', async () => {
        const runId = await queuedFor('github')
        spent()

        await deliver()

        expect(await job()).toMatchObject({ status: 'succeeded', attempts: 5 })
        expect(await run(runId)).toMatchObject({
            status: 'dispatch_failed',
            result: { error: { code: 'dispatch_gave_up' } }
        })
        expect(sends('github')).toBe(0)
    })

    it.each([
        [3, 'running'],
        [4, 'dispatch_failed']
    ])('on claim %i of five leaves the run %s, one claim being kept spare', async (claim, status) => {
        const runId = await queuedFor('github')
        exec('UPDATE job SET attempts = ?', claim - 1)

        await deliver()

        expect(await job()).toMatchObject({ attempts: claim, maxAttempts: 5 })
        expect(await run(runId)).toMatchObject({ status })
    })

    it('leaves a claimed run to the reconciler', async () => {
        const runId = await queuedFor('github')
        exec('UPDATE run SET dispatch_uncertain = 1')
        spent()

        await deliver()

        expect(await run(runId)).toMatchObject({ status: 'queued', version: 1 })
    })

    it('comes again when the run cannot be ended', async () => {
        await queuedFor('github')
        spent()
        const override = {
            transition: async () => {
                throw new Error('database is down')
            }
        }

        await deliver({ store: { ...store, ...override } })

        expect(await job()).toMatchObject({ status: 'pending', attempts: 4 })
    })

    it('sends as usual for a job that was given only one claim', async () => {
        const runId = await queuedFor('github')
        const handler = handlerWith()

        await handler(
            { ...(await job()), attempts: 1, maxAttempts: 1, id: ids.next() },
            { signal: new AbortController().signal }
        )

        expect(await run(runId)).toMatchObject({ status: 'running' })
    })
})
