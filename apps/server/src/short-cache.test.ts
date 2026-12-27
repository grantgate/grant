// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { KEPT_MS, shortCache } from './short-cache.ts'

function setUp(max?: number) {
    let now = 0
    let made = 0
    const read = shortCache<number>({ now: () => new Date(now) }, max)

    return {
        at: (time: number) => {
            now = time
        },
        read: (key: string, until = Number.MAX_SAFE_INTEGER) =>
            read(key, async () => ({ value: ++made, until }))
    }
}

describe('what is kept a little while', () => {
    it('makes a value once for all who ask while it is made, and for a while after', async () => {
        const { at, read } = setUp()

        expect(await Promise.all([read('a'), read('a'), read('b')])).toEqual([1, 1, 2])
        at(KEPT_MS - 1)
        expect(await read('a')).toBe(1)
        at(KEPT_MS)
        expect(await read('a')).toBe(3)
    })

    it('counts its time from when the value is there, however long the making took', async () => {
        let now = 0
        let made = 0
        const read = shortCache<number>({ now: () => new Date(now) })
        const slow = async () => {
            now += 2 * KEPT_MS
            return { value: ++made, until: Number.MAX_SAFE_INTEGER }
        }

        expect(await Promise.all([read('a', slow), read('a', slow)])).toEqual([1, 1])
        now += KEPT_MS - 1
        expect(await read('a', slow)).toBe(1)
    })

    it('takes one made after now for expired, as a clock that was set back leaves it', async () => {
        const { at, read } = setUp()
        at(100_000)
        await read('a')
        at(99_999)

        expect(await read('a')).toBe(2)
    })

    it('keeps one no longer than it holds for, and one that holds for no time not at all', async () => {
        const { at, read } = setUp()

        expect(await read('a', 500)).toBe(1)
        at(499)
        expect(await read('a')).toBe(1)
        at(500)
        expect(await read('a', 0)).toBe(2)
        expect(await read('a')).toBe(3)
    })

    it('does not keep a failure', async () => {
        const read = shortCache<number>({ now: () => new Date(0) })
        const failing = () => Promise.reject(new Error('no'))

        await expect(read('a', failing)).rejects.toThrow('no')

        expect(await read('a', async () => ({ value: 1, until: KEPT_MS }))).toBe(1)
    })

    it('lets the oldest go where it has as many as it may', async () => {
        const { read } = setUp(2)

        await read('a')
        await read('b')
        await read('c')

        expect(await read('b')).toBe(2)
        expect(await read('a')).toBe(4)
    })
})
