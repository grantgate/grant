// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { createScheduler, type ScheduledTask } from './scheduler.ts'

describe('scheduler', () => {
    let now = new Date('2026-12-11T10:00:00Z')
    const clock = { now: () => now }

    it('runs each task at the first tick, then once its interval has passed', async () => {
        const runs: string[] = []
        const task = (name: string, everyMs: number): ScheduledTask => ({
            name,
            everyMs,
            run: async (at) => void runs.push(`${name}@${at.getTime() - Date.parse('2026-12-11T10:00:00Z')}`)
        })
        const scheduler = createScheduler({
            tasks: [task('scan', 60_000), task('prune', 3_600_000)],
            clock,
            log: { error: () => {} }
        })

        await scheduler.tick()
        now = new Date(now.getTime() + 59_999)
        await scheduler.tick()
        now = new Date(now.getTime() + 1)
        await scheduler.tick()

        expect(runs).toEqual(['scan@0', 'prune@0', 'scan@60000'])
    })

    it('runs after a backward clock correction and counts the next interval from that run', async () => {
        const initial = new Date('2026-12-11T10:00:00Z')
        let wallTime = initial
        const observed: Date[] = []
        const scheduler = createScheduler({
            tasks: [{ name: 'scan', everyMs: 1000, run: async (at) => void observed.push(at) }],
            clock: { now: () => wallTime },
            log: { error: () => {} }
        })
        await scheduler.tick()
        const corrected = new Date(initial.getTime() - 300_000)
        wallTime = corrected
        await scheduler.tick()
        wallTime = new Date(corrected.getTime() + 999)
        await scheduler.tick()
        expect(observed).toEqual([initial, corrected])

        wallTime = new Date(corrected.getTime() + 1000)
        await scheduler.tick()
        expect(observed).toEqual([initial, corrected, wallTime])
    })

    it('logs a failed task, runs the others, and tries it again at its next time', async () => {
        now = new Date('2026-12-11T10:00:00Z')
        const errors: Array<{ fields: object; message: string }> = []
        let calls = 0
        const scheduler = createScheduler({
            tasks: [
                {
                    name: 'broken',
                    everyMs: 1000,
                    run: async () => {
                        calls += 1
                        throw new Error('database is locked')
                    }
                },
                {
                    name: 'fine',
                    everyMs: 1000,
                    run: async () => {
                        calls += 10
                    }
                }
            ],
            clock,
            log: { error: (fields, message) => errors.push({ fields, message }) }
        })

        await scheduler.tick()
        now = new Date(now.getTime() + 1000)
        await scheduler.tick()

        expect(calls).toBe(22)
        expect(errors).toHaveLength(2)
        expect(errors[0]).toMatchObject({
            fields: { task: 'broken' },
            message: expect.stringMatching(/failed/)
        })
    })

    it('does not start a tick while one is under way', async () => {
        let release = () => {}
        let calls = 0
        const scheduler = createScheduler({
            tasks: [
                {
                    name: 'slow',
                    everyMs: 0,
                    run: () => {
                        calls += 1
                        return new Promise<void>((resolve) => {
                            release = resolve
                        })
                    }
                }
            ],
            clock,
            log: { error: () => {} }
        })

        const first = scheduler.tick()
        const second = scheduler.tick()

        expect(second).toBe(first)
        release()
        await first
        const third = scheduler.tick()

        expect(third).not.toBe(first)
        release()
        await third
        expect(calls).toBe(2)
    })

    it('does not overlap or deadlock when a task awaits a nested tick', async () => {
        const order: string[] = []
        const scheduler = createScheduler({
            tasks: [
                {
                    name: 'first',
                    everyMs: 1000,
                    async run() {
                        await Promise.resolve()
                        await scheduler.tick()
                        await expect(scheduler.stop()).rejects.toThrow('inside its active tick')
                        order.push('first completed')
                    }
                },
                {
                    name: 'second',
                    everyMs: 1000,
                    async run() {
                        order.push('second started')
                    }
                }
            ],
            clock,
            log: { error: () => {} }
        })
        const outer = scheduler.tick()
        await outer
        expect(order).toEqual(['first completed', 'second started'])
    })

    it('drains only the current task and starts no more work until restarted', async () => {
        let release!: () => void
        const waiting = new Promise<void>((resolve) => {
            release = resolve
        })
        const order: string[] = []
        const scheduler = createScheduler({
            tasks: [
                {
                    name: 'first',
                    everyMs: 0,
                    async run() {
                        order.push('first')
                        await waiting
                    }
                },
                {
                    name: 'second',
                    everyMs: 0,
                    async run() {
                        order.push('second')
                    }
                }
            ],
            clock,
            log: { error: () => {} }
        })
        const active = scheduler.tick()
        let stopped = false
        const stopping = scheduler.stop().then(() => {
            stopped = true
        })
        let alsoStopped = false
        const alsoStopping = scheduler.stop().then(() => {
            alsoStopped = true
        })
        expect(scheduler.tick()).toBe(active)
        await Promise.resolve()
        expect(stopped).toBe(false)
        expect(alsoStopped).toBe(false)
        expect(() => scheduler.start(60_000)).toThrow('Wait for scheduler shutdown')
        release()
        await Promise.all([active, stopping, alsoStopping])
        await scheduler.tick()
        expect(order).toEqual(['first'])
        try {
            scheduler.start(60_000)
            await scheduler.tick()
            expect(order).toEqual(['first', 'first', 'second'])
        } finally {
            await scheduler.stop()
        }
    })

    it('ticks on its own once started, until stopped', async () => {
        let calls = 0
        const scheduler = createScheduler({
            tasks: [
                {
                    name: 'often',
                    everyMs: 0,
                    run: async () => {
                        calls += 1
                    }
                }
            ],
            clock,
            log: { error: () => {} }
        })

        scheduler.start(5)
        await expect.poll(() => calls).toBeGreaterThanOrEqual(3)
        await scheduler.stop()
        const stopped = calls

        await new Promise((resolve) => setTimeout(resolve, 30))
        expect(calls).toBe(stopped)
    })
})
