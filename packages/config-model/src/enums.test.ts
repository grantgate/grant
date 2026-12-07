// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { LOCK_HOLDING_STATUSES, RUN_STATUSES } from './enums.ts'

describe('canonical enums', () => {
    it('only lists lock-holding statuses that are real run statuses', () => {
        for (const status of LOCK_HOLDING_STATUSES) {
            expect(RUN_STATUSES).toContain(status)
        }
    })

    it('has no duplicate run statuses', () => {
        expect(new Set(RUN_STATUSES).size).toBe(RUN_STATUSES.length)
    })
})
