// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { clientKey, rateLimit } from './rate-limit.ts'

function clock() {
    let at = 0

    return { now: () => new Date(at), advance: (ms: number) => (at += ms) }
}

describe('clientKey', () => {
    it.each([
        ['198.51.100.7', '198.51.100.7'],
        ['::ffff:198.51.100.7', '198.51.100.7'],
        ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
        ['2001:0db8:0001:0002::9', '2001:db8:1:2::/64'],
        ['2001:db8::1', '2001:db8:0:0::/64'],
        ['fe80::1%eth0', 'fe80:0:0:0::/64'],
        ['::1', '0:0:0:0::/64']
    ])('%s → %s', (address, key) => {
        expect(clientKey(address)).toBe(key)
    })
})

describe('rateLimit', () => {
    it('allows max calls per window per client, then again after the window', () => {
        const time = clock()
        const limit = rateLimit({ max: 2, windowMs: 1000, clock: time })

        expect([limit.take('a'), limit.take('a'), limit.take('a'), limit.take('b')]).toEqual([
            true,
            true,
            false,
            true
        ])
        time.advance(1000)
        expect(limit.take('a')).toBe(true)
    })

    it('counts every address of an IPv6 /64 as one client', () => {
        const limit = rateLimit({ max: 1, windowMs: 1000, clock: clock() })

        expect(limit.take('2001:db8:1:2::1')).toBe(true)
        expect(limit.take('2001:db8:1:2::ffff')).toBe(false)
        expect(limit.take('2001:db8:1:3::1')).toBe(true)
    })

    it('holds at most maxKeys clients, forgetting the oldest, and sweeps expired ones', () => {
        const time = clock()
        const limit = rateLimit({ max: 1, windowMs: 1000, clock: time, maxKeys: 3 }) as ReturnType<
            typeof rateLimit
        > & { size: number }

        for (const client of ['a', 'b', 'c', 'd']) {
            limit.take(client)
        }

        expect(limit.size).toBe(3)
        // `a` was forgotten, so it starts a new window; `d` is still counted.
        expect(limit.take('a')).toBe(true)
        expect(limit.take('d')).toBe(false)

        time.advance(1000)
        limit.take('e')
        expect(limit.size).toBe(1)
    })
})

describe('giveBack', () => {
    it('gives back one call that was allowed, however many were refused after it', () => {
        const time = clock()
        const limit = rateLimit({ max: 2, windowMs: 1000, clock: time })
        limit.take('a')
        limit.take('a')
        limit.take('a')

        limit.giveBack('a')
        limit.giveBack('b')

        expect([limit.take('a'), limit.take('a')]).toEqual([true, false])
        expect([limit.take('b'), limit.take('b'), limit.take('b')]).toEqual([true, true, false])
    })
})

describe('left', () => {
    it('says how many calls a client has left without counting one', () => {
        let now = new Date('2026-12-10T10:00:00Z')
        const limit = rateLimit({ max: 2, windowMs: 60_000, clock: { now: () => now } })

        expect([limit.left('a'), limit.left('a')]).toEqual([2, 2])
        limit.take('a')
        expect(limit.left('a')).toBe(1)
        limit.take('a')
        limit.take('a')
        expect([limit.left('a'), limit.left('b')]).toEqual([0, 2])
        now = new Date(now.getTime() + 60_000)
        expect(limit.left('a')).toBe(2)
    })
})

describe('spent', () => {
    it('says a client has no call left without counting one', () => {
        let now = new Date('2026-12-10T10:00:00Z')
        const limit = rateLimit({ max: 2, windowMs: 60_000, clock: { now: () => now } })

        expect(limit.spent('203.0.113.1')).toBe(false)
        limit.take('203.0.113.1')
        expect([limit.spent('203.0.113.1'), limit.spent('203.0.113.1')]).toEqual([false, false])
        expect(limit.take('203.0.113.1')).toBe(true)
        expect(limit.spent('203.0.113.1')).toBe(true)
        expect(limit.spent('203.0.113.2')).toBe(false)
        now = new Date(now.getTime() + 60_000)
        expect(limit.spent('203.0.113.1')).toBe(false)
    })
})
