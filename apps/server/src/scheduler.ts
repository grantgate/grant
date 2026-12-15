// SPDX-License-Identifier: Apache-2.0
// Periodic tasks (09 §8.1): each runs when the process starts and then every `everyMs`. A task only puts
// work on the queue or deletes what has aged out, with dedupe keys, so a second replica running the same
// tasks does no harm until leader election (D-09.2) picks one.

import type { Clock } from '@grantgate/core'

export interface ScheduledTask {
    name: string
    everyMs: number
    run(now: Date): Promise<void>
}

export interface Scheduler {
    /** Runs every task that is due, one after another: resolves when they are done. */
    tick(): Promise<void>
    /** Ticks every `tickMs` until stopped. */
    start(tickMs: number): void
    /** Stops ticking, and waits for a tick under way. */
    stop(): Promise<void>
}

export function createScheduler(options: {
    tasks: readonly ScheduledTask[]
    clock: Clock
    log: { error(fields: object, message: string): void }
}): Scheduler {
    const lastRun = new Map<string, number>()
    let ticking: Promise<void> | undefined
    let timer: ReturnType<typeof setInterval> | undefined

    async function runDue() {
        for (const task of options.tasks) {
            const now = options.clock.now()
            const startedAt = now.getTime()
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
                    { err: error, task: task.name },
                    'a scheduled task failed; it runs again at its next time'
                )
            }
        }
    }

    function tick() {
        // One tick at a time: a tick that takes longer than the interval is not run twice at once.
        ticking ??= runDue().finally(() => {
            ticking = undefined
        })

        return ticking
    }

    return {
        tick,
        start(tickMs) {
            if (timer) {
                return
            }

            void tick()
            timer = setInterval(() => void tick(), tickMs)
            timer.unref()
        },
        async stop() {
            clearInterval(timer)
            timer = undefined
            await ticking
        }
    }
}
