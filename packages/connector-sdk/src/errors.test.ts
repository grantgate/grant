// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { ConnectorError, parseRetryAfter } from './errors.ts'
import { createTestContext, FakeNetworkFailure } from './testing/index.ts'

const response = (status: number, body: unknown = {}, headers: Record<string, string> = {}) =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers })

describe('ConnectorError.fromResponse', () => {
    it.each([
        [401, {}, 'auth_failed', false, 'yes'],
        [403, { message: 'Resource not accessible by integration' }, 'permission_denied', false, 'yes'],
        [403, { message: 'You have exceeded a secondary rate limit' }, 'rate_limited', true, 'yes'],
        [404, {}, 'not_found', false, 'yes'],
        [409, {}, 'conflict', false, 'yes'],
        [422, { message: 'Unexpected inputs provided' }, 'invalid_request', false, 'yes'],
        [429, {}, 'rate_limited', true, 'yes'],
        [500, {}, 'unavailable', true, 'unknown'],
        [502, '<html>Bad gateway</html>', 'unavailable', true, 'unknown']
    ] as const)('maps %i to %s', async (status, body, code, retryable, sentToProvider) => {
        const error = await ConnectorError.fromResponse(response(status, body), 'Dispatch')

        expect(error).toMatchObject({ code, options: { retryable, sentToProvider, providerStatus: status } })
        expect(error.message).toMatch(/^Dispatch failed: the provider answered HTTP \d+/)
    })

    it('reads the message inside a Google error envelope', async () => {
        const error = await ConnectorError.fromResponse(
            response(403, {
                error: {
                    code: 403,
                    message: 'This Chat app is not a member of this space.',
                    status: 'PERMISSION_DENIED'
                }
            }),
            'Post'
        )

        expect(error.options.providerMessage).toBe('This Chat app is not a member of this space.')
    })

    it('takes the first message that is text, so an object does not hide Google’s', async () => {
        const error = await ConnectorError.fromResponse(
            response(404, { message: { detail: 1 }, error: { message: 'Chat app not found' } }),
            'Post'
        )

        expect(error.options.providerMessage).toBe('Chat app not found')
    })

    it('reads Retry-After, trims the provider message and takes overrides', async () => {
        const error = await ConnectorError.fromResponse(
            response(403, { message: 'x'.repeat(900) }, { 'retry-after': '30' }),
            'Dispatch',
            { message: 'Slow down.', hint: 'Wait a minute.' }
        )

        expect(error).toMatchObject({
            code: 'rate_limited',
            message: 'Slow down.',
            options: { retryAfterMs: 30_000, hint: 'Wait a minute.' }
        })
        expect(error.options.providerMessage).toHaveLength(500)
    })

    it('measures an HTTP-date Retry-After against the clock it is given', async () => {
        const error = await ConnectorError.fromResponse(
            response(429, {}, { 'retry-after': 'Mon, 07 Dec 2026 08:00:30 GMT' }),
            'Dispatch',
            { now: new Date('2026-12-07T08:00:00Z') }
        )

        expect(error.options.retryAfterMs).toBe(30_000)
    })

    it('keeps rate-limit classification when the provider gives an unusable delay', async () => {
        const reply = () => response(403, {}, { 'retry-after': '1.5' })
        expect((await ConnectorError.fromResponse(reply(), 'Send')).code).toBe('permission_denied')
        const error = await ConnectorError.fromResponse(reply(), 'Dispatch', { rateLimitOnRetryAfter: true })
        expect(error.code).toBe('rate_limited')
        expect(error.options).not.toHaveProperty('retryAfterMs')
    })

    it('parses Retry-After as seconds or an HTTP date', () => {
        const now = new Date('2026-12-07T08:00:00Z')

        expect(parseRetryAfter('12', now)).toBe(12_000)
        expect(parseRetryAfter('Mon, 07 Dec 2026 08:01:00 GMT', now)).toBe(60_000)
        expect(parseRetryAfter('mon, 07 dec 2026 08:01:00 gmt', now)).toBe(60_000)
        expect(parseRetryAfter('Mon, 07 Dec 2026 07:00:00 GMT', now)).toBe(0)
        expect(parseRetryAfter('Monday, 07-Dec-26 08:01:00 GMT', now)).toBe(60_000)
        expect(parseRetryAfter('Mon Dec  7 08:01:00 2026', now)).toBe(60_000)
        for (const invalid of ['1.5', '-1', '+1', '2026-12-07', 'Mon, 07 Dec 2026 08:01:00 PST']) {
            expect(parseRetryAfter(invalid, now), invalid).toBeUndefined()
        }
        expect(parseRetryAfter('soon', now)).toBeUndefined()
        expect(parseRetryAfter(null, now)).toBeUndefined()
    })
})

describe('createTestContext', () => {
    it('blocks egress to anything but the fakes, and records every request', async () => {
        const ctx = createTestContext({
            fakes: [{ url: 'https://fake.test', fetch: async () => new Response('ok') }]
        })

        expect(await (await ctx.http('https://fake.test/a', { operation: 'probe' })).text()).toBe('ok')
        await expect(ctx.http('https://example.com/')).rejects.toMatchObject({ code: 'egress_blocked' })
        expect(ctx.http.recorder.requests.map((r) => [r.url, r.operation])).toEqual([
            ['https://fake.test/a', 'probe'],
            ['https://example.com/', undefined]
        ])
    })

    it('maps simulated network failures as SafeFetch does', async () => {
        const failing = (kind: 'connect' | 'timeout') =>
            createTestContext({
                fakes: [
                    {
                        url: 'https://fake.test',
                        fetch: async () => {
                            throw new FakeNetworkFailure(kind)
                        }
                    }
                ]
            })

        await expect(failing('connect').http('https://fake.test/')).rejects.toMatchObject({
            code: 'unavailable',
            options: { sentToProvider: 'no', retryable: true }
        })
        await expect(failing('timeout').http('https://fake.test/')).rejects.toMatchObject({
            code: 'timeout',
            options: { sentToProvider: 'unknown' }
        })
    })

    it('expires kv entries on the fake clock and reports missing secrets', async () => {
        const ctx = createTestContext({ secrets: { A: 'a' } })

        await ctx.kv.set('k', 1, 60)
        ctx.clock.advance(59_000)
        expect(await ctx.kv.get('k')).toBe(1)
        ctx.clock.advance(1_000)
        expect(await ctx.kv.get('k')).toBeUndefined()

        expect(await ctx.secrets.get('A')).toBe('a')
        await expect(ctx.secrets.get('B')).rejects.toMatchObject({ code: 'auth_failed' })
    })
})
