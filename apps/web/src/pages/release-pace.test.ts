// SPDX-License-Identifier: Apache-2.0
// How often a page asks while runs are unfinished, told of changes or not.

import type { RunStatus } from '@grantgate/config-model'
import { afterEach, describe, expect, it } from 'vitest'
import type { ListedRelease } from '../api.ts'
import { setLiveState } from '../live-state.ts'
import { listEvery } from './release-ran.ts'
import { pollEvery } from './release-runs.tsx'

afterEach(() => setLiveState('off'))

/** The runs as a page of runs reads them, and as the list of releases does. */
const both = (statuses: RunStatus[]) => {
    const runs = statuses.map((status) => ({ status }))
    const release = { ran: { unfinished: true, runs } } as unknown as ListedRelease

    return [pollEvery(runs), listEvery([release])]
}

describe('how often unfinished runs are asked about', () => {
    it.each<[RunStatus[], number, number]>([
        [['running'], 5_000, 15_000],
        [['queued', 'succeeded'], 5_000, 15_000],
        [['awaiting_approval'], 15_000, 15_000],
        [['awaiting_approval', 'blocked'], 15_000, 15_000],
        [['blocked'], 15_000, 30_000],
        [['running', 'blocked'], 5_000, 15_000]
    ])('%j: every %i ms, and every %i ms while told of changes', (statuses, alone, live) => {
        for (const state of ['off', 'down', 'offline'] as const) {
            setLiveState(state)
            expect(both(statuses)).toEqual([alone, alone])
        }
        setLiveState('live')
        expect(both(statuses)).toEqual([live, live])
    })

    it('does not ask once all are over', () => {
        setLiveState('live')

        expect(pollEvery([{ status: 'failed' }])).toBe(false)
        expect(listEvery([])).toBe(false)
    })
})
