// SPDX-License-Identifier: Apache-2.0
// What one reader had the server work out is kept a little while for the next: judging a configuration can
// take seconds of the one thread the server has.

import type { Clock } from '@grantgate/core'

export const KEPT_MS = 10_000
export const KEPT_MAX = 100

/**
 * Keeps what `make` gives of a key for KEPT_MS from when it is there, and never past `until`, the time on the
 * clock at which the value itself stops holding (0: it is not to be kept). All who ask for the key meanwhile
 * get the same, while it is still being made as well. What fails is not kept, and no more than `max` keys are.
 */
export function shortCache<Value>(clock: Clock, max = KEPT_MAX) {
    const entries = new Map<string, { since: number; until: number; made: Promise<Value> }>()

    /** What is kept of a key, or being made for it, and still holds at `asked`. */
    const held = (key: string, asked: number) => {
        const found = entries.get(key)
        // One from after now was made before the clock was set back: how old it is cannot be told.
        return found && asked >= found.since && asked < found.until ? found : undefined
    }
    const kept = (key: string, make: () => Promise<{ value: Value; until: number }>): Promise<Value> => {
        const asked = clock.now().getTime()
        const found = held(key, asked)
        if (found) return found.made
        entries.delete(key)
        // A Map gives its keys in the order they were put, so the first is the oldest.
        if (entries.size >= max) entries.delete(entries.keys().next().value as string)
        const entry = { since: asked, until: Number.POSITIVE_INFINITY } as {
            since: number
            until: number
            made: Promise<Value>
        }
        entry.made = make().then(
            ({ value, until }) => {
                // However long the making took, those who waited for it have not used up its time.
                entry.since = clock.now().getTime()
                entry.until = Math.min(entry.since + KEPT_MS, until)
                return value
            },
            (error) => {
                if (entries.get(key) === entry) entries.delete(key)
                throw error
            }
        )
        entries.set(key, entry)

        return entry.made
    }
    /** Whether asking for the key now would make nothing. */
    kept.holds = (key: string) => held(key, clock.now().getTime()) !== undefined

    return kept
}
