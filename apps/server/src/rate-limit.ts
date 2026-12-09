// SPDX-License-Identifier: Apache-2.0
// A fixed-window limit per key, in memory per replica (09 D-09.6).

import type { Clock } from '@grantgate/core'

export interface RateLimit {
    /** True while `key` is within its limit; counts the call. */
    take(key: string): boolean
}

export function rateLimit({
    max,
    windowMs,
    clock
}: {
    max: number
    windowMs: number
    clock: Clock
}): RateLimit {
    const windows = new Map<string, { count: number; resetAt: number }>()

    return {
        take(key) {
            const now = clock.now().getTime()
            const current = windows.get(key)

            if (!current || current.resetAt <= now) {
                // Drop expired windows now and then, so the map does not grow without bound.
                if (windows.size > 10_000) {
                    for (const [stale, window] of windows) {
                        if (window.resetAt <= now) {
                            windows.delete(stale)
                        }
                    }
                }

                windows.set(key, { count: 1, resetAt: now + windowMs })
                return true
            }

            current.count += 1
            return current.count <= max
        }
    }
}
