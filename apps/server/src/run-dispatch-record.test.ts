// SPDX-License-Identifier: Apache-2.0
// What records where a send led is not given up at its first failure.

import type { RunRepository } from '@grantgate/core'
import { describe, expect, it } from 'vitest'
import { recording } from './run-dispatch-record.ts'

type Change = Parameters<RunRepository['transition']>[0]

const change = (to: Change['to']): Change => ({
    id: 'r1',
    from: ['queued'],
    to,
    now: new Date('2030-01-07T09:00:00Z'),
    patch: { externalRef: { id: 'build-7' } }
})

/**
 * Runs whose first `fails` writes after the claim throw, with what was tried, waited and logged. `time` is
 * how long there is to try in, which the waits use up.
 */
function failing(fails: number, time = 0) {
    const tried: Change[] = []
    const waited: number[] = []
    const logged: object[] = []
    let failed = 0
    let left = time
    const runs = recording(
        {
            getRunDetail: async () => undefined,
            appendRunEvent: async () => true,
            transition: async (each) => {
                tried.push(each)
                if (!each.patch?.callbackTokenHash && failed++ < fails)
                    throw new Error('database is locked: token=abc123')
                return true
            }
        },
        {
            log: { error: (fields) => logged.push(fields) },
            left: () => left,
            pause: async (ms) => {
                waited.push(ms)
                left -= ms
            }
        }
    )

    return { runs, tried, waited, logged }
}

const claim: Change = {
    ...change('queued'),
    expectedVersion: 4,
    patch: { dispatchUncertain: true, callbackTokenHash: 'hash' }
}
/** The writes that say nothing was started, as dispatchRun makes them. */
const unstarted = (to: Change['to']): Change => ({
    ...change(to),
    expectedVersion: undefined,
    patch: { dispatchUncertain: false }
})

describe('the write that records an accepted run', () => {
    // `failed`: where it ran, written after its result, which keeps the status.
    it.each(['running', 'succeeded', 'failed'] as const)('to %s is tried until it takes', async (to) => {
        const { runs, tried, waited, logged } = failing(2)

        expect(await runs.transition(change(to))).toBe(true)

        expect(tried).toHaveLength(3)
        expect(waited).toEqual([200, 400])
        expect(logged).toEqual([])
    })

    it('that names no run is tried until it takes as well', async () => {
        const { runs, tried } = failing(2)
        const patch = { dispatchUncertain: true, executorState: { dispatchAccepted: true } }

        expect(await runs.transition({ ...change('queued'), patch })).toBe(true)

        expect(tried).toHaveLength(3)
    })

    it('is given up after three tries, with the reference in the log and nothing of the failure', async () => {
        const { runs, tried, logged } = failing(3)

        await expect(runs.transition(change('running'))).rejects.toThrow('database is locked')

        expect(tried).toHaveLength(3)
        expect(logged).toEqual([expect.objectContaining({ runId: 'r1', externalRef: { id: 'build-7' } })])
        expect(JSON.stringify(logged)).not.toContain('abc123')
    })

    it('goes on with longer waits while there is time, and starts no try after it', async () => {
        const { runs, tried, waited } = failing(100, 30_000)

        await expect(runs.transition(change('running'))).rejects.toThrow('database is locked')

        expect(waited).toEqual([200, 400, 800, 1600, 3200, 5000, 5000, 5000, 5000])
        expect(tried).toHaveLength(10)
    })

    it('is not held to a version, which a report of the run may have moved', async () => {
        const { runs, tried } = failing(1)

        await runs.transition(claim)
        await runs.transition(change('running'))

        expect(tried.map((each) => each.expectedVersion)).toEqual([4, undefined, undefined])
    })
})

describe('the write that records that nothing was started', () => {
    it.each(['queued', 'dispatch_failed'] as const)(
        'to %s is tried again, held to the version the claim left',
        async (to) => {
            const { runs, tried } = failing(2)

            await runs.transition(claim)
            expect(await runs.transition(unstarted(to))).toBe(true)

            expect(tried.map((each) => each.expectedVersion)).toEqual([4, undefined, 5, 5])
        }
    )

    it('keeps to the version it names where there was no claim', async () => {
        const { runs, tried } = failing(1)

        await runs.transition({ ...unstarted('dispatch_failed'), expectedVersion: 2 })

        expect(tried.map((each) => each.expectedVersion)).toEqual([2, 2])
    })
})

describe('the write that records what was said of a send that rules nothing out', () => {
    const doubted: Change = {
        ...change('queued'),
        patch: { dispatchUncertain: true },
        events: [{ type: 'error', actor: 'system', payload: { during: 'dispatch' } }]
    }

    it('is tried again, held to the version the claim left', async () => {
        const { runs, tried } = failing(2)

        await runs.transition(claim)
        expect(await runs.transition(doubted)).toBe(true)

        expect(tried.map((each) => each.expectedVersion)).toEqual([4, undefined, 5, 5])
    })

    it('is given up with the run in the log, and nothing of the failure', async () => {
        const { runs, logged } = failing(3)

        await runs.transition(claim)
        await expect(runs.transition(doubted)).rejects.toThrow('database is locked')

        expect(logged).toEqual([expect.objectContaining({ runId: 'r1' })])
        expect(JSON.stringify(logged)).not.toContain('abc123')
    })
})

describe('any other write', () => {
    it('is tried once', async () => {
        const { runs, tried, waited } = failing(1, 30_000)

        await expect(
            runs.transition({ ...change('queued'), patch: { dispatchUncertain: true } })
        ).rejects.toThrow('database is locked')

        expect(tried).toHaveLength(1)
        expect(waited).toEqual([])
    })
})

describe('the read after a claim whose write failed', () => {
    /** Runs whose claim fails, and whose first `fails` reads do. */
    function unanswered(fails: number) {
        let reads = 0
        const logged: object[] = []
        const runs = recording(
            {
                getRunDetail: async () => {
                    if (reads++ < fails) throw new Error('database is down: token=abc123')
                    return undefined
                },
                appendRunEvent: async () => true,
                transition: async () => {
                    const code = 'SQLITE_IOERR'
                    throw Object.assign(new Error('connection lost: token=abc123'), { code })
                }
            },
            { log: { error: (fields) => logged.push(fields) }, left: () => 0, pause: async () => {} }
        )
        const claimed = () => expect(runs.transition(claim)).rejects.toThrow('connection lost')

        return { runs, claimed, logged, reads: () => reads }
    }

    it('is tried like a write', async () => {
        const { runs, claimed, reads, logged } = unanswered(2)
        await claimed()

        expect(await runs.getRunDetail('r1')).toBeUndefined()

        expect(reads()).toBe(3)
        // The claim's own failure, and nothing of the reads that were tried again.
        expect(logged).toHaveLength(1)
    })

    it('has the failure of the claim logged, by its class and code only', async () => {
        const { claimed, logged } = unanswered(0)

        await claimed()

        expect(logged).toEqual([
            { runId: 'r1', errorName: 'Error', causeName: undefined, code: 'SQLITE_IOERR' }
        ])
        expect(JSON.stringify(logged)).not.toMatch(/abc123|connection lost/)
    })

    it('is given up with the run in the log, and nothing of the failure', async () => {
        const { runs, claimed, logged } = unanswered(3)
        await claimed()

        await expect(runs.getRunDetail('r1')).rejects.toThrow('database is down')

        expect(logged).toEqual([
            expect.objectContaining({ runId: 'r1', code: 'SQLITE_IOERR' }),
            expect.objectContaining({ runId: 'r1' })
        ])
        expect(JSON.stringify(logged)).not.toContain('abc123')
    })

    it('is the only read tried again', async () => {
        const { runs, reads } = unanswered(1)

        await expect(runs.getRunDetail('r1')).rejects.toThrow('database is down')

        expect(reads()).toBe(1)
    })
})
