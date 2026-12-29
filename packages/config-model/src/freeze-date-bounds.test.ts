// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { freezeDateBounds } from './freeze-date-bounds.ts'

const start = '2027-04-12T00:00:00Z'
const ms = Date.parse(start)

describe('freezeDateBounds', () => {
    it('matches config duration validation at millisecond precision', () => {
        expect(freezeDateBounds(start, '2027-04-12T00:00:00.0001Z')).toBeUndefined()
        const end = '2027-05-12T00:00:00Z'
        expect(freezeDateBounds(start, '2027-05-12T00:00:00.0001Z')).toEqual({
            startMs: ms,
            endMs: Date.parse(end) + 1
        })
        expect(freezeDateBounds(start, '2027-05-12T00:00:00.001Z')).toBeUndefined()
    })

    it('can map a valid positive span to an empty interval on the clock', () => {
        expect(freezeDateBounds('2027-04-12T00:00:00.0001Z', '2027-04-12T00:00:00.001Z')).toEqual({
            startMs: ms + 1,
            endMs: ms + 1
        })
    })
})
