// SPDX-License-Identifier: Apache-2.0
// A fixed-window limit per client, in memory per replica (09 D-09.6). IPv6 clients count per /64, the block
// one subscriber usually gets, so rotating addresses inside it does not reset the count. The map is swept
// at most once per window and never holds more than `maxKeys`: a flood of new addresses costs constant
// work per request and bounded memory.

import type { Clock } from '@grantgate/core'

export interface RateLimit {
    /** Calls allowed in one window, for the error that says so. */
    readonly max: number
    /** How long one window lasts. */
    readonly windowMs: number
    /** True while `client` (an IP address) is within its limit; counts the call. */
    take(client: string): boolean
    /** True when `client` has no call left in its window. Counts nothing. */
    spent(client: string): boolean
}

/** A limit that also takes back a call which came to nothing. */
export interface ReturningRateLimit extends RateLimit {
    /** Gives `client` back one call it took. */
    giveBack(client: string): void
    /** How many calls `client` has left in its window. Counts nothing. */
    left(client: string): number
}

/** Default room for distinct clients in one window. */
export const RATE_LIMIT_MAX_KEYS = 50_000

/** The first four groups of an IPv6 address (its /64); an IPv4 or IPv4-mapped address as is. */
export function clientKey(address: string): string {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)

    if (mapped) {
        return mapped[1] as string
    }

    if (!address.includes(':')) {
        return address
    }

    const [head = '', tail] = address.toLowerCase().split('%')[0]?.split('::') ?? []
    const left = head ? head.split(':') : []
    const right = tail ? tail.split(':') : []
    const groups =
        tail === undefined
            ? left
            : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]

    return `${groups
        .slice(0, 4)
        .map((group) => group.replace(/^0+(?=.)/, '') || '0')
        .join(':')}::/64`
}

export function rateLimit({
    max,
    windowMs,
    clock,
    maxKeys = RATE_LIMIT_MAX_KEYS
}: {
    max: number
    windowMs: number
    clock: Clock
    maxKeys?: number
}): ReturningRateLimit {
    const windows = new Map<string, { count: number; resetAt: number }>()
    let nextSweepAt = 0

    return {
        max,
        windowMs,
        spent(client) {
            const current = windows.get(clientKey(client))

            return current !== undefined && current.resetAt > clock.now().getTime() && current.count >= max
        },
        left(client) {
            const current = windows.get(clientKey(client))
            const used = current && current.resetAt > clock.now().getTime() ? current.count : 0

            return Math.max(0, max - used)
        },
        giveBack(client) {
            const current = windows.get(clientKey(client))

            // Calls over the limit are counted too. They were refused, so they are not what is given back.
            if (current && current.resetAt > clock.now().getTime())
                current.count = Math.min(current.count, max) - 1
        },
        take(client) {
            const now = clock.now().getTime()
            const key = clientKey(client)
            const current = windows.get(key)

            if (current && current.resetAt > now) {
                current.count += 1
                return current.count <= max
            }

            if (now >= nextSweepAt) {
                nextSweepAt = now + windowMs

                for (const [stale, window] of windows) {
                    if (window.resetAt <= now) {
                        windows.delete(stale)
                    }
                }
            }

            windows.delete(key)

            // Still full of live windows: forget the oldest (a Map keeps insertion order).
            while (windows.size >= maxKeys) {
                const oldest = windows.keys().next().value

                if (oldest === undefined) {
                    break
                }

                windows.delete(oldest)
            }

            windows.set(key, { count: 1, resetAt: now + windowMs })
            return true
        },
        get size() {
            return windows.size
        }
    } as ReturningRateLimit & { readonly size: number }
}
