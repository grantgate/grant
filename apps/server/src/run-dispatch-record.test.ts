// SPDX-License-Identifier: Apache-2.0
// The write of an accepted run is not given up at its first failure.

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

/** Runs whose first `fails` writes throw, with what was tried, waited and logged. */
function failing(fails: number) {
    const tried: Change[] = []
    const waited: number[] = []
    const logged: object[] = []
    const runs = recording(
        {
            getRunDetail: async () => undefined,
            appendRunEvent: async () => true,
            transition: async (each) => {
                tried.push(each)
                if (tried.length <= fails) throw new Error('database is locked: token=abc123')
                return true
            }
        },
        {
            log: { error: (fields) => logged.push(fields) },
            pause: async (ms) => {
                waited.push(ms)
            }
        }
    )

    return { runs, tried, waited, logged }
}

describe('the write that records an accepted run', () => {
    it.each(['running', 'succeeded'] as const)('to %s is tried until it takes', async (to) => {
        const { runs, tried, waited, logged } = failing(2)

        expect(await runs.transition(change(to))).toBe(true)

        expect(tried).toHaveLength(3)
        expect(waited).toEqual([200, 400])
        expect(logged).toEqual([])
    })

    it('is given up after three tries, with the reference in the log and nothing of the failure', async () => {
        const { runs, tried, logged } = failing(3)

        await expect(runs.transition(change('running'))).rejects.toThrow('database is locked')

        expect(tried).toHaveLength(3)
        expect(logged).toEqual([expect.objectContaining({ runId: 'r1', externalRef: { id: 'build-7' } })])
        expect(JSON.stringify(logged)).not.toContain('abc123')
    })

    it.each(['queued', 'dispatch_failed'] as const)('is the only kind tried again, not %s', async (to) => {
        const { runs, tried, waited } = failing(1)

        await expect(runs.transition(change(to))).rejects.toThrow('database is locked')

        expect(tried).toHaveLength(1)
        expect(waited).toEqual([])
    })
})
