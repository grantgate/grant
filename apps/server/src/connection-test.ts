// SPDX-License-Identifier: Apache-2.0
// Testing a connection and recording what was found (11 §5.2), shared by the Test button and the health job
// (D-11.16): in one process, one test of a connection version runs at a time, and whoever asks meanwhile
// gets its result. Replicas apart (a `web` and a `worker`) may each test it, as two people may.

import type { ConnectionRow, ConnectionStore } from '@grantgate/db'
import type { TestResult } from './connector-runtime.ts'

export type RunTest = (connection: ConnectionRow, signal?: AbortSignal) => Promise<TestResult | undefined>

export interface TestOutcome {
    result: TestResult
    /** False when the connection changed (or was turned off) while it was tested: nothing was recorded. */
    recorded: boolean
}

export interface ConnectionTester {
    /**
     * Tests the connection as read and records the result for that version. Undefined when its connector has
     * no test. A test of the same version already running is joined; otherwise `admit` may refuse a new one
     * (`limited`).
     */
    test(
        connection: ConnectionRow,
        options?: { admit?: () => boolean; signal?: AbortSignal }
    ): Promise<TestOutcome | undefined | 'limited'>
}

export function createConnectionTester(options: {
    store: Pick<ConnectionStore, 'recordConnectionStatus'>
    test?: RunTest
}): ConnectionTester {
    const running = new Map<string, Promise<TestOutcome | undefined>>()

    async function testAndRecord(connection: ConnectionRow, signal?: AbortSignal) {
        const result = await options.test?.(connection, signal)

        if (!result) {
            return undefined
        }

        // Only about the version it tested: a change saved meanwhile is not what it found working or not.
        const recorded = await options.store.recordConnectionStatus(
            { orgId: connection.orgId },
            connection.id,
            {
                rowVersion: connection.rowVersion,
                status: result.status,
                detail: result.detail,
                ...(result.words && { words: result.words }),
                checkedAt: result.checkedAt
            }
        )

        return { result, recorded }
    }

    return {
        async test(connection, { admit, signal } = {}) {
            // One test per version: a request about a newer version does not take an older version's result.
            const key = `${connection.id}@${connection.rowVersion}`
            let test = running.get(key)

            if (!test) {
                if (admit && !admit()) {
                    return 'limited'
                }

                test = testAndRecord(connection, signal).finally(() => running.delete(key))
                running.set(key, test)
            }

            return test
        }
    }
}
