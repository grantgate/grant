// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest'
import { approvalExpiry } from './approval-expiry.ts'
import { createScheduler } from './scheduler.ts'

describe('approval expiry scheduler', () => {
    it('sweeps bounded batches on startup and once per scheduler interval', async () => {
        const start = new Date('2026-12-14T10:00:00Z')
        let now = start
        const expireDueApprovals = vi.fn(async () => 0)
        const scheduler = createScheduler({
            clock: { now: () => now },
            tasks: [approvalExpiry({ expireDueApprovals })],
            log: { error: vi.fn() }
        })
        try {
            scheduler.start(15_000)
            await scheduler.tick()
            expect(expireDueApprovals.mock.calls).toEqual([[start, 200]])
            now = new Date(start.getTime() + 14_999)
            await scheduler.tick()
            expect(expireDueApprovals).toHaveBeenCalledTimes(1)
            now = new Date(start.getTime() + 15_000)
            await scheduler.tick()
            expect(expireDueApprovals.mock.calls).toEqual([
                [start, 200],
                [now, 200]
            ])
        } finally {
            await scheduler.stop()
        }
    })
})
