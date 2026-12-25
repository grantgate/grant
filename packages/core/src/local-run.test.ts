// SPDX-License-Identifier: Apache-2.0
import { beforeEach, describe, expect, it } from 'vitest'
import { type LocalRunInput, startLocalRun } from './local-run.ts'
import { fixedClock, type MemoryRuns, memoryRuns, storeClock } from './runs.fixtures.ts'

let clock: ReturnType<typeof fixedClock>
let runs: MemoryRuns

beforeEach(() => {
    clock = fixedClock()
    runs = memoryRuns(clock)
    runs.add({ id: 'r1', status: 'queued' })
})

const HOUR = 3_600_000
const start = (input: Partial<LocalRunInput> = {}) =>
    startLocalRun(
        { runs, clock: storeClock(clock) },
        { runId: 'r1', executorState: { items: {} }, timeoutMs: HOUR, ...input }
    )
const run = () => runs.runs.get('r1')
const window = () => ({ from: clock.now().getTime() - 1, until: clock.now().getTime() + HOUR })
const evidence = {} as NonNullable<LocalRunInput['evidence']>

describe('startLocalRun', () => {
    it('runs a queued run in one write, with its time limit and nothing to send or call back with', async () => {
        const now = clock.now()

        expect(await start({ expectedVersion: 1, timeWindow: window(), evidence })).toEqual({
            kind: 'running'
        })

        const timeoutAt = new Date(now.getTime() + HOUR)
        expect(run()).toMatchObject({
            status: 'running',
            version: 2,
            executorState: { items: {} },
            startedAt: now,
            timeoutAt,
            // Not looked at before its limit.
            nextReconcileAt: timeoutAt,
            dispatchUncertain: false,
            callbackTokenHash: null,
            externalRef: null
        })
        expect(runs.events).toMatchObject([
            { type: 'status_changed', fromStatus: 'queued', toStatus: 'running', actor: 'system' }
        ])
    })

    it.each([
        ['running', 'running'],
        ['cancelled', 'cancelled'],
        ['succeeded', 'succeeded']
    ] as const)('leaves a %s run alone, so starting twice is safe', async (status, told) => {
        runs.setStatus('r1', status)

        expect(await start()).toEqual({ kind: 'skipped', status: told })

        expect(run()).toMatchObject({ status, version: 1 })
        expect(runs.events).toEqual([])
    })

    it('leaves a run that may have been sent to the reconciler', async () => {
        const claimed = run()
        if (claimed) claimed.dispatchUncertain = true

        expect(await start()).toEqual({ kind: 'skipped', status: 'uncertain' })

        expect(run()).toMatchObject({ status: 'queued', version: 1 })
    })

    it('does not start a run written since it was judged', async () => {
        expect(await start({ expectedVersion: 0 })).toEqual({ kind: 'skipped', status: 'changed' })
        expect(await start({ runId: 'other' })).toEqual({ kind: 'skipped', status: 'missing' })

        expect(runs.events).toEqual([])
    })

    it.each<[string, () => Partial<LocalRunInput>]>([
        ['the minute that was judged is over', () => ({ timeWindow: { from: 0, until: 1 } })],
        ['what was judged no longer holds', () => ({ evidence })]
    ])('asks for the run to be judged again when %s', async (_case, input) => {
        runs.evidenceHolds = () => false

        expect(await start(input())).toEqual({ kind: 'rejudge' })

        expect(run()).toMatchObject({ status: 'queued', version: 1 })
        expect(runs.events).toEqual([])
    })

    it.each([
        [
            'cancelled',
            () => {
                runs.setStatus('r1', 'cancelled')
            },
            { kind: 'skipped', status: 'cancelled' }
        ],
        [
            'claimed',
            () => {
                const current = run()
                // As a claim leaves it: marked, and written.
                if (current) Object.assign(current, { dispatchUncertain: true, version: 2 })
            },
            { kind: 'skipped', status: 'uncertain' }
        ],
        [
            'written',
            () => {
                const current = run()
                if (current) current.version++
            },
            { kind: 'skipped', status: 'changed' }
        ]
    ])('loses to a run %s between the read and the write', async (_case, meanwhile, outcome) => {
        runs.beforeTransition = meanwhile

        expect(await start({ evidence })).toEqual(outcome)

        expect(runs.events).toEqual([])
    })
})
