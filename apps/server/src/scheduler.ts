// SPDX-License-Identifier: Apache-2.0
// Periodic tasks (09 §8.1): each runs when the process starts and then every `everyMs`. A task only puts
// work on the queue or deletes what has aged out, with dedupe keys, so a second replica running the same
// tasks does no harm until leader election (D-09.2) picks one.

import { AsyncLocalStorage } from 'node:async_hooks'
import type { Clock } from '@grantgate/core'
import { logFields } from './error-text.ts'

// Poll more frequently than the shortest production task interval (15 seconds). If a poll
// arrives just before a task is due, it can pick it up on the next poll, not a full interval later.
export const SCHEDULER_POLL_MS = 1000

export interface ScheduledTask {
    name: string
    everyMs: number
    run(now: Date): Promise<void>
}

export interface Scheduler {
    /** Runs due tasks in order. A nested call from a task is a no-op, not a wait on itself. */
    tick(): Promise<void>
    /** Ticks every `tickMs` until stopped. Wait for stop to finish before restarting. */
    start(tickMs: number): void
    /** Stops starting tasks and waits for the current one. Call start to resume. */
    stop(): Promise<void>
}

export function createScheduler(options: {
    tasks: readonly ScheduledTask[]
    clock: Clock
    /** Optional monotonic time source for scheduling; tasks still receive the wall clock. */
    elapsedMs?: () => number
    log: { error(fields: object, message: string): void }
}): Scheduler {
    const lastRun = new Map<string, number>()
    const tickContext = new AsyncLocalStorage<Promise<void>>()
    let ticking: Promise<void> | undefined
    let stopped = false
    let draining = false
    let timer: ReturnType<typeof setInterval> | undefined

    async function runDue() {
        for (const task of options.tasks) {
            if (stopped) break
            const now = options.clock.now()
            const startedAt = options.elapsedMs?.() ?? now.getTime()
            const last = lastRun.get(task.name)

            // After a backward clock correction, run on this tick and start a new interval.
            if (last !== undefined && startedAt >= last && startedAt - last < task.everyMs) {
                continue
            }

            // Counted from the start of the run: a slow run does not push the next one later and later.
            lastRun.set(task.name, startedAt)

            try {
                await task.run(now)
            } catch (error) {
                options.log.error(
                    { ...logFields(error), task: task.name },
                    'a scheduled task failed; it runs again at its next time'
                )
            }
        }
    }

    function tick() {
        if (ticking) {
            // A task must not wait for the tick that is waiting for it.
            return tickContext.getStore() === ticking ? Promise.resolve() : ticking
        }
        if (stopped) return Promise.resolve()
        let complete!: () => void
        let fail!: (reason: unknown) => void
        const promise = new Promise<void>((resolve, reject) => {
            complete = resolve
            fail = reject
        })
        ticking = promise
        void tickContext.run(promise, runDue).then(
            () => {
                ticking = undefined
                complete()
            },
            (error: unknown) => {
                ticking = undefined
                fail(error)
            }
        )
        return promise
    }

    return {
        tick,
        start(tickMs) {
            if (draining) throw new Error('Wait for scheduler shutdown before restarting')
            if (timer) {
                return
            }

            stopped = false
            timer = setInterval(() => void tick(), tickMs)
            timer.unref()
            void tick()
        },
        async stop() {
            if (ticking && tickContext.getStore() === ticking)
                throw new Error('Cannot stop the scheduler from inside its active tick')
            stopped = true
            clearInterval(timer)
            timer = undefined
            if (draining) {
                await ticking
                return
            }
            draining = true
            try {
                await ticking
            } finally {
                draining = false
            }
        }
    }
}
