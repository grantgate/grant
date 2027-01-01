// SPDX-License-Identifier: Apache-2.0
import { said } from '@grantgate/words'
import { describe, expect, it } from 'vitest'
import { ConnectorError, type ConnectorErrorCode, checkFailure, parseRetryAfter, saidOf } from './errors.ts'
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
        expect(error.message).toMatch(/^Dispatch failed: the provider answered HTTP \d+\.$/)
    })

    it.each([
        [401, 'credentials'],
        [403, 'may do'],
        [404, 'names and addresses'],
        [409, 'its state at the provider before you try again'],
        [413, 'send fewer or smaller inputs, or a smaller card'],
        [422, 'settings'],
        [429, 'rate limit'],
        [503, 'Check there whether anything already happened before you try again'],
        [302, 'whether anything already happened before you try again']
    ])('says how to fix a %i when the caller does not', async (status, hint) => {
        const error = await ConnectorError.fromResponse(response(status === 302 ? 302 : status), 'Send')

        expect(error.options.hint).toContain(hint)
        expect(
            (await ConnectorError.fromResponse(response(status), 'Send', { hint: 'Do this.' })).options.hint
        ).toBe('Do this.')
    })

    // What the reconciler goes by, whatever the words: it adds no such advice to a hint that gives it.
    it.each([
        [409, true],
        [500, true],
        [302, true],
        [401, false],
        [404, false],
        [429, false]
    ])('marks whether its own hint for a %i says to look first', async (status, looks) => {
        const own = await ConnectorError.fromResponse(response(status === 302 ? 302 : status), 'Status')
        const given = await ConnectorError.fromResponse(response(status === 302 ? 302 : status), 'Status', {
            hint: 'Do this.'
        })

        expect(own.options.hintLooksFirst === true).toBe(looks)
        expect(given.options.hintLooksFirst).toBeUndefined()
    })

    it('keeps that mark with its hint, and drops it with a hint that takes its place', () => {
        const first = new ConnectorError('unknown', 'First.', {
            retryable: false,
            sentToProvider: 'yes',
            hint: 'Look first.',
            hintLooksFirst: true
        })

        expect(first.amended({ retryable: true }).options.hintLooksFirst).toBe(true)
        expect(first.amended({ hint: 'Set it again.' }).options).not.toHaveProperty('hintLooksFirst')
        expect(first.amended({ hint: undefined }).options).not.toHaveProperty('hintLooksFirst')
        expect(first.amended({ hint: 'Look.', hintLooksFirst: true }).options.hintLooksFirst).toBe(true)
    })

    it('names Grant’s hint beside what it says of the answer, and what failed where that is named', async () => {
        const failed = { id: 'failure.not_answered' }
        const bare = await ConnectorError.fromResponse(response(401), 'Send')
        const named = await ConnectorError.fromResponse(response(401), 'Send', { failed })
        const waits = await ConnectorError.fromResponse(response(429), 'Send', {
            rateLimitOnRetryAfter: true,
            failed,
            message: 'Refused.',
            words: { id: 'failure.withheld_message' }
        })

        const hint = [{ id: 'provider.auth_failed' }]
        expect(bare.options.words).toEqual({ hint })
        expect(named.options.words).toEqual({ message: [failed], hint })
        // The message given is not said then, and neither is its name.
        expect(waits.options.words).toEqual({ message: [failed], hint: [{ id: 'provider.wait_rate_limit' }] })
    })

    it('keeps the name of what stays when something is said anew', () => {
        const [first, second] = [{ id: 'failure.not_answered' }, { id: 'failure.searched_none' }]
        const advice = { id: 'provider.unknown' }
        const error = new ConnectorError('unknown', 'First.', {
            retryable: false,
            sentToProvider: 'yes',
            hint: 'Look.',
            words: { message: [first], hint: [advice] }
        })

        expect(error.amended({ retryable: true }).options.words).toBe(error.options.words)
        expect(error.amended({ hint: 'Wait.' }).options.words).toEqual({ message: [first] })
        expect(error.amended({}, 'Second.').options.words).toEqual({ hint: [advice] })
        expect(error.amended({ words: second }, 'Second.').options.words).toEqual({
            message: [second],
            hint: [advice]
        })
        expect(error.amended({ hint: 'Wait.' }, 'Second.').options).not.toHaveProperty('words')
        expect(error.amended({ hint: undefined }).options.words).toEqual({ message: [first] })
    })

    it('keeps the code and the cause of what is said anew', () => {
        const cause = new TypeError('bound-secret')
        const code: ConnectorErrorCode = 'unavailable'
        const first = new ConnectorError(code, 'First.', { retryable: true, sentToProvider: 'no' }, cause)
        const again = first.amended({ sentToProvider: 'yes', hint: 'Wait.' }, 'Again.')

        expect(again).toMatchObject({ code, message: 'Again.', options: { retryable: true, hint: 'Wait.' } })
        expect(again.options.sentToProvider).toBe('yes')
        expect(again.cause).toBe(cause)
        expect(saidOf(again)).toBe('Again. Wait.')
        expect(first.amended({}).message).toBe('First.')
    })

    it('says a fixed sentence of a check that failed unexpectedly, and logs only the class', () => {
        const { log, logs } = createTestContext()
        const known = new ConnectorError('auth_failed', 'Refused.', {
            retryable: false,
            sentToProvider: 'no'
        })

        expect(checkFailure(known, 'sign_in', log)).toEqual({ message: 'Refused.' })
        expect(logs).toEqual([])
        expect(checkFailure(new TypeError('bound-secret'), 'sign_in', log)).toEqual({
            message:
                'Grant met an unexpected error during this check. Test again; if it keeps failing, see the server log.',
            words: { id: 'connection_check.unexpected' }
        })
        // A message and what to do are each named, in that order.
        const advised = new ConnectorError('auth_failed', 'Refused.', {
            retryable: false,
            sentToProvider: 'no',
            hint: 'Wait.',
            words: said('provider.rate_limited', { hint: 'Wait.' }).words
        })

        expect(checkFailure(advised, 'sign_in', log)).toEqual({
            message: 'Refused. Wait.',
            words: { message: [{ english: 'Refused.' }], hint: [{ id: 'provider.rate_limited' }] }
        })
        expect(logs).toEqual([
            {
                level: 'warn',
                message: 'A connection check failed unexpectedly',
                fields: { check: 'sign_in', errorName: 'TypeError' }
            }
        ])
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
