// SPDX-License-Identifier: Apache-2.0
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { bareAddress, nodeClientIp } from './client-ip.ts'

const seen = async (hops: number, forwarded?: string) => {
    const app = new Hono().get('/', (c) => c.text(nodeClientIp(hops)(c) ?? 'none'))
    // app.request has no socket, as a test client has none.
    const response = await app.request('/', { headers: forwarded ? { 'x-forwarded-for': forwarded } : {} })

    return response.text()
}

describe('nodeClientIp', () => {
    it('never reads X-Forwarded-For unless proxies are trusted', async () => {
        expect(await seen(0, '203.0.113.9')).toBe('none')
    })

    it('takes the address the outermost trusted proxy saw', async () => {
        // Client-supplied junk first, then what each of two proxies appended.
        expect(await seen(2, '6.6.6.6, 203.0.113.9, 10.0.0.2')).toBe('203.0.113.9')
        expect(await seen(1, '6.6.6.6, 203.0.113.9')).toBe('203.0.113.9')
        expect(await seen(2, '203.0.113.9')).toBe('none')
    })

    it('drops a port a proxy added, and ignores an entry that is not an address', async () => {
        expect(await seen(1, '203.0.113.9:51234')).toBe('203.0.113.9')
        expect(await seen(1, '[2001:db8::1]:51234')).toBe('2001:db8::1')
        expect(await seen(1, 'unknown')).toBe('none')
        expect(await seen(1, '203.0.113.9:51234:1')).toBe('none')
    })
})

describe('bareAddress', () => {
    it.each([
        ['203.0.113.9', '203.0.113.9'],
        ['2001:db8::1', '2001:db8::1'],
        ['[2001:db8::1]', '2001:db8::1'],
        ['203.0.113.9:443', '203.0.113.9'],
        ['_hidden', null],
        ['999.1.1.1', null]
    ])('%s → %s', (entry, address) => {
        expect(bareAddress(entry)).toBe(address)
    })
})
