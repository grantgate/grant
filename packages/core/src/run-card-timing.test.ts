// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { finishedRunCardTiming } from './run-card-timing.ts'

const start = new Date('2026-12-16T10:00:00Z')

describe('run card timing', () => {
    it.each([
        [0, 0n, '0s'],
        [999, 0n, '0s'],
        [12_500, 12n, '12s'],
        [252_999, 252n, '4m 12s'],
        [3_600_000, 3_600n, '1h 0m 0s'],
        [90_061_000, 90_061n, '25h 1m 1s']
    ])('renders %i recorded milliseconds as whole seconds', (elapsed, durationSeconds, duration) => {
        expect(
            finishedRunCardTiming({ startedAt: start, finishedAt: new Date(start.getTime() + elapsed) }, 'en')
        ).toEqual({ run: { durationSeconds }, result: { duration } })
    })

    it('does not round up a very large difference just under a whole second', () => {
        expect(
            finishedRunCardTiming(
                {
                    startedAt: new Date(-8_640_000_000_000_000),
                    finishedAt: new Date(8_639_999_999_999_999)
                },
                'en'
            ).run.durationSeconds
        ).toBe(17_279_999_999_999n)
    })

    it.each([
        { reason: 'missing start', startedAt: null, finishedAt: start },
        { reason: 'missing finish', startedAt: start, finishedAt: null },
        { reason: 'invalid start', startedAt: new Date(NaN), finishedAt: start },
        { reason: 'invalid finish', startedAt: start, finishedAt: new Date(NaN) },
        { reason: 'finish before start', startedAt: start, finishedAt: new Date(start.getTime() - 1) }
    ])('omits elapsed time for $reason', (timing) => {
        expect(finishedRunCardTiming(timing, 'en')).toEqual({
            run: { durationSeconds: null },
            result: { duration: null }
        })
    })

    it('localizes the display duration without changing the elapsed seconds', () => {
        const timing = { startedAt: start, finishedAt: new Date(start.getTime() + 252_000) }
        expect(finishedRunCardTiming(timing, 'th')).toEqual({
            run: { durationSeconds: 252n },
            result: { duration: '4 นาที 12 วิ' }
        })
    })
})
