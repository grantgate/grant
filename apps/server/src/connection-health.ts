// SPDX-License-Identifier: Apache-2.0
// Connection health (11 D-11.16, US-013): every connection that can be tested is tested every 15 minutes by
// the `connection.health` job, and soon after a change of its settings or secrets (which clears its last
// check), so a broken connection shows before someone presses a button that needs it.

import type { IdGenerator } from '@grantgate/core'
import type { ConnectionStore, RunStore } from '@grantgate/db'
import type { ConnectionTester } from './connection-test.ts'
import { type JobHandler, PermanentJobError } from './jobs.ts'
import type { ScheduledTask } from './scheduler.ts'

export const CONNECTION_HEALTH_JOB = 'connection.health'
/** How old a connection's last check may be before it is checked again (D-11.16). */
export const HEALTH_INTERVAL_MS = 15 * 60_000
/** How often the scheduler looks for connections due a check. */
export const HEALTH_SCAN_MS = 60_000
/**
 * Connections put on the queue in one scan; the rest wait for the next. Those already queued are not counted,
 * so up to 7,500 connections are checked every 15 minutes (500 a minute).
 */
export const HEALTH_BATCH = 500
/** A health job's dedupe key: `conn:{id}:health` (09 §8.1). */
const QUEUED = { prefix: 'conn:', suffix: ':health' }

/** Puts a health check on the queue for each connection due one: at most one waiting per connection. */
export function healthChecks(options: {
    store: Pick<ConnectionStore, 'connectionsToCheck'> & Pick<RunStore, 'enqueue'>
    ids: IdGenerator
    /** The connector kinds that have a test. */
    kinds: readonly string[]
}): ScheduledTask {
    // What this process queued, by connection version, and when. A version is queued once per interval:
    // a check that keeps failing without recording anything (the database, a test stopped each time) does
    // not come back every scan, while a changed connection (a new version) is checked at once.
    const queued = new Map<string, number>()

    return {
        name: 'connection.health',
        everyMs: HEALTH_SCAN_MS,
        async run(now) {
            for (const [key, at] of queued) {
                if (now.getTime() - at >= HEALTH_INTERVAL_MS) {
                    queued.delete(key)
                }
            }

            const due = await options.store.connectionsToCheck({
                before: new Date(now.getTime() - HEALTH_INTERVAL_MS),
                kinds: options.kinds,
                limit: HEALTH_BATCH,
                unlessQueued: QUEUED
            })

            for (const connection of due) {
                const key = `${connection.id}@${connection.rowVersion}`

                if (queued.has(key)) {
                    continue
                }

                queued.set(key, now.getTime())
                await options.store.enqueue({
                    id: options.ids.next(),
                    orgId: connection.orgId,
                    type: CONNECTION_HEALTH_JOB,
                    payload: { connectionId: connection.id },
                    runAt: now,
                    dedupeKey: `${QUEUED.prefix}${connection.id}${QUEUED.suffix}`,
                    // Not retried: the next scan finds it still due (09 §8.1).
                    maxAttempts: 1,
                    onDuplicate: 'skip'
                })
            }
        }
    }
}

/** Tests the connection as it is now, and records what was found. */
export function healthCheckHandler(options: {
    store: Pick<ConnectionStore, 'getConnection'>
    tester: ConnectionTester
}): JobHandler {
    return async (job, { signal }) => {
        const connectionId = (job.payload as { connectionId?: unknown } | null)?.connectionId

        if (typeof connectionId !== 'string' || !job.orgId) {
            throw new PermanentJobError('invalid_payload', 'A connection.health job names no connection.')
        }

        const connection = await options.store.getConnection({ orgId: job.orgId }, connectionId)

        // Deleted or turned off since it was put on the queue: there is nothing to check.
        if (!connection || connection.status === 'disabled') {
            return
        }

        await options.tester.test(connection, { signal })
    }
}
