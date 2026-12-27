// SPDX-License-Identifier: Apache-2.0
// Filling a route's limit without sending a limit of requests, which a busy machine may not finish inside a
// test's time. A test file mocks './rate-limit.ts' with `watchedRateLimit`, then fills the limit with `asIfSent`.

import type * as rateLimits from './rate-limit.ts'

const counted: Array<() => boolean> = []

/** The limiter module, noting every call that its limits count. For `vi.mock`. */
export async function watchedRateLimit(original: () => Promise<unknown>): Promise<typeof rateLimits> {
    const actual = (await original()) as typeof rateLimits

    return {
        ...actual,
        rateLimit(options) {
            const limit = actual.rateLimit(options)
            const take = limit.take

            limit.take = (client) => {
                counted.push(() => take(client))
                return take(client)
            }

            return limit
        }
    }
}

/**
 * Counts as `times` requests like this one would: `send` runs once, and each limit that it counted against
 * counts it `times - 1` more. Answers what that one request was answered.
 */
export async function asIfSent<T>(times: number, send: () => T | Promise<T>): Promise<T> {
    const from = counted.length
    const answer = await send()
    const calls = counted.slice(from)

    if (calls.length === 0) throw new Error('the request counted against no limit')

    for (let n = 1; n < times; n++) {
        for (const call of calls) call()
    }

    return answer
}
