// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest'
import { approvalExpiry, startMaintenance } from './approval-expiry.ts'
import { createScheduler, SCHEDULER_POLL_MS } from './scheduler.ts'

describe('approval expiry scheduler', () => {
    it('picks up a sweep on the next poll when a timer fires just before it is due', async () => {
        vi.useFakeTimers()
        const start = Date.UTC(2026, 11, 14, 10)
        vi.setSystemTime(start)
        const expireDueApprovals = vi.fn(async (): Promise<string[]> => [])
        const scheduler = createScheduler({
            clock: { now: () => new Date(Date.now() - (Date.now() === start ? 0 : 2000)) },
            // Make the scheduled poll arrive one millisecond before the elapsed deadline.
            elapsedMs: () => (Date.now() === start ? 0 : Date.now() - start - 1),
            tasks: [approvalExpiry({ expireDueApprovals })],
            log: { error: vi.fn() }
        })
        try {
            scheduler.start(SCHEDULER_POLL_MS)
            await vi.advanceTimersByTimeAsync(15_000)
            expect(expireDueApprovals.mock.calls).toEqual([[new Date(start), 200]])
            await vi.advanceTimersByTimeAsync(SCHEDULER_POLL_MS)
            expect(expireDueApprovals.mock.calls).toEqual([
                [new Date(start), 200],
                [new Date(start + 15_000 + SCHEDULER_POLL_MS - 2000), 200]
            ])
        } finally {
            await scheduler.stop()
            vi.useRealTimers()
        }
    })

    it.each(['maintenance', 'approvals'] as const)(
        'sweeps independently and waits for %s on shutdown',
        async (last) => {
            vi.useFakeTimers()
            const start = Date.UTC(2026, 11, 14, 10)
            vi.setSystemTime(start)
            let releaseMaintenance = () => {}
            let releaseExpiry = () => {}
            const maintenance = new Promise<void>((resolve) => {
                releaseMaintenance = resolve
            })
            const expiry = new Promise<string[]>((resolve) => {
                releaseExpiry = () => resolve([])
            })
            const expireDueApprovals = vi
                .fn(async (): Promise<string[]> => [])
                .mockResolvedValueOnce([])
                .mockImplementationOnce(() => expiry)
            const workerTask = vi.fn(() => maintenance)
            const schedules = startMaintenance(
                { expireDueApprovals },
                {
                    tasks: [{ name: 'worker-maintenance', everyMs: 60_000, run: workerTask }],
                    clock: { now: () => new Date() },
                    elapsedMs: () => Date.now() - start,
                    log: { error: vi.fn() }
                }
            )
            try {
                expect(workerTask).toHaveBeenCalledTimes(1)
                expect(expireDueApprovals.mock.calls).toEqual([[new Date(start), 200]])
                await vi.advanceTimersByTimeAsync(15_000)
                expect(expireDueApprovals.mock.calls).toEqual([
                    [new Date(start), 200],
                    [new Date(start + 15_000), 200]
                ])
                const drained = vi.fn()
                const stopped = Promise.all([schedules.maintenance.stop(), schedules.approvals.stop()]).then(
                    drained
                )
                if (last === 'approvals') releaseMaintenance()
                else releaseExpiry()
                await vi.advanceTimersByTimeAsync(60_000)
                expect(drained).not.toHaveBeenCalled()
                expect(expireDueApprovals).toHaveBeenCalledTimes(2)
                expect(workerTask).toHaveBeenCalledTimes(1)
                if (last === 'approvals') releaseExpiry()
                else releaseMaintenance()
                await stopped
                expect(drained).toHaveBeenCalledOnce()
            } finally {
                releaseMaintenance()
                releaseExpiry()
                await Promise.all([schedules.maintenance.stop(), schedules.approvals.stop()])
                vi.useRealTimers()
            }
        }
    )

    it('sweeps bounded batches on startup and once per scheduler interval', async () => {
        const start = new Date('2026-12-14T10:00:00Z')
        let now = start
        const expireDueApprovals = vi.fn(async (): Promise<string[]> => [])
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
