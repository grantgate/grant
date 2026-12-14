// SPDX-License-Identifier: Apache-2.0

import type { Environment } from '@grantgate/config-model'
import { freezeDateBounds } from './freeze-date-bounds.ts'

type FreezeDate = Environment['policies']['freezeDates'][number]

export type FixedDateFreezeOutcome =
    | { kind: 'inactive' }
    | { kind: 'active'; endsAt: Date }
    | { kind: 'unavailable' }

/** Evaluate only fixed windows from validated config, using absolute time and [start, end).
 * Pass plain data from the config parser. Span validation matches its millisecond precision.
 * `endsAt` is the first representable millisecond at or after the latest active end.
 * No recurring windows, override permissions, or dispatch decisions are evaluated here.
 */
export function fixedDateFreezeAt(
    windows: readonly Pick<FreezeDate, 'start' | 'end'>[],
    now: Date
): FixedDateFreezeOutcome {
    let at: number
    try {
        at = Date.prototype.getTime.call(now)
    } catch {
        return { kind: 'unavailable' }
    }
    if (!Number.isFinite(at) || !Array.isArray(windows)) return { kind: 'unavailable' }

    let latestEnd = -Infinity
    for (const window of windows) {
        const bounds = freezeDateBounds(window?.start, window?.end)
        if (!bounds) return { kind: 'unavailable' }
        if (bounds.startMs <= at && at < bounds.endMs) latestEnd = Math.max(latestEnd, bounds.endMs)
    }
    if (latestEnd === -Infinity) return { kind: 'inactive' }
    return { kind: 'active', endsAt: new Date(latestEnd) }
}
