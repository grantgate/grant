// SPDX-License-Identifier: Apache-2.0
// A fixed Clock and a sequential IdGenerator for tests, so failures replay exactly. Apart from the database
// harness: other packages' tests take them too, without its drivers.
import type { Clock, IdGenerator } from '@grantgate/core'

export const ids: IdGenerator = (() => {
    let next = 0

    // Sequential, and different in the leading digits as UUIDv7 ids are (their timestamp and sequence come
    // first), so ids derived from a seed's prefix do not collide.
    return {
        next: () => {
            const hex = (++next).toString(16)

            return `${hex.padStart(8, '0')}-0000-7000-8000-${hex.padStart(12, '0')}`
        }
    }
})()

export const clock = (() => {
    let at = Date.parse('2026-12-07T00:00:00.000Z')

    return {
        now: () => new Date(at),
        advance: (ms: number) => {
            at += ms
        }
    } satisfies Clock & { advance(ms: number): void }
})()
