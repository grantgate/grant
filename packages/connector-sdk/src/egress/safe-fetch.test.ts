// SPDX-License-Identifier: Apache-2.0
// SafeFetch over a scripted transport: the checks every edition shares. The Node transport is tested
// against real sockets in node/transport.test.ts.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConnectorError } from '../errors.ts'
import { told } from '../told.fixtures.ts'
import { formatAddress } from './ip.ts'
import { NO_PRIVATE_ACCESS, parseEgressAllowPrivate } from './policy.ts'
import {
    abortError,
    createSafeFetch as create,
    type Transport,
    type TransportRequest,
    type TransportResponse
} from './safe-fetch.ts'

const createSafeFetch: typeof create = (options) => told(create(options))

type Reply = {
    status?: number
    headers?: Record<string, string>
    body?: string | AsyncIterable<Uint8Array>
    /** Wait for the request's signal to fire, then fail as a transport does. */
    hang?: boolean
}

function scripted(routes: Record<string, Reply>, dns?: Record<string, string[]>) {
    const sent: Array<TransportRequest & { addressText: string }> = []
    const lookups: string[] = []
    const transport: Transport = {
        ...(dns && {
            resolve: async (host: string) => {
                lookups.push(host)
                return dns[host] ?? []
            }
        }),
        async send(request): Promise<TransportResponse> {
            sent.push({
                ...request,
                headers: new Headers(request.headers),
                addressText: request.addresses.map(formatAddress).join(',')
            })
            const reply = routes[`${request.method} ${request.url.href}`] ??
                routes[request.url.href] ?? { status: 404 }

            if (reply.hang) {
                await new Promise((resolve) =>
                    request.signal.addEventListener('abort', resolve, { once: true })
                )
                throw abortError(request.signal, request.url.hostname, 'unknown')
            }
            const body = reply.body ?? ''

            return {
                status: reply.status ?? 200,
                statusText: '',
                headers: new Headers(reply.headers),
                body:
                    typeof body === 'string'
                        ? (async function* () {
                              yield new TextEncoder().encode(body)
                          })()
                        : body,
                cancel: () => undefined
            }
        }
    }

    return { transport, sent, lookups }
}

const policy = { privateAccess: NO_PRIVATE_ACCESS }

async function failure(promise: Promise<unknown>) {
    try {
        await promise
    } catch (error) {
        expect(error).toBeInstanceOf(ConnectorError)
        return error as ConnectorError
    }

    throw new Error('expected a failure')
}

describe('SafeFetch', () => {
    it('sends with a Grant user agent and returns the response', async () => {
        const { transport, sent } = scripted({ 'https://api.example.com/x?q=1': { body: 'hello' } })
        const logs: unknown[] = []
        const fetch = createSafeFetch({
            transport,
            policy,
            version: '1.2.3',
            log: { debug() {}, info: (_m, fields) => logs.push(fields), warn() {}, error() {} },
            now: () => 0
        })
        const response = await fetch('https://api.example.com/x?q=1', {
            headers: { host: 'evil.internal', authorization: 'Bearer secret' },
            operation: 'probe'
        })

        expect(await response.text()).toBe('hello')
        expect(sent[0]?.headers.get('user-agent')).toBe('Grant/1.2.3')
        expect(sent[0]?.headers.get('host')).toBeNull()
        // No query string, headers or body in the log.
        expect(logs).toEqual([
            { method: 'GET', host: 'api.example.com', status: 200, durationMs: 0, operation: 'probe' }
        ])
    })

    it('resolves once per hop and connects to the address it checked', async () => {
        const { transport, sent, lookups } = scripted(
            { 'https://api.example.com/': { body: 'ok' } },
            { 'api.example.com': ['140.82.112.3', '2606:4700::1'] }
        )

        await createSafeFetch({ transport, policy, version: '0' })('https://api.example.com/')
        expect(lookups).toEqual(['api.example.com'])
        expect(sent[0]?.addressText).toBe('140.82.112.3,2606:4700:0:0:0:0:0:1')
    })

    it('refuses a host whose DNS answer mixes public and private addresses, before connecting', async () => {
        const { transport, sent } = scripted({}, { 'mixed.example.com': ['140.82.112.3', '10.0.0.1'] })
        const error = await failure(
            createSafeFetch({ transport, policy, version: '0' })('https://mixed.example.com/')
        )

        expect(error).toMatchObject({ code: 'egress_blocked', options: { sentToProvider: 'no' } })
        expect(sent).toEqual([])
    })

    it('checks every redirect hop, and refuses metadata on the way', async () => {
        const { transport, sent } = scripted({
            'https://api.example.com/start': {
                status: 302,
                headers: { location: 'http://169.254.169.254/latest' }
            }
        })
        const error = await failure(
            createSafeFetch({ transport, policy, version: '0' })('https://api.example.com/start')
        )

        expect(error.code).toBe('egress_blocked')
        // The first hop reached the provider, so this is not "never sent".
        expect(error.options.sentToProvider).toBe('yes')
        expect(sent).toHaveLength(1)
    })

    it('follows at most 3 redirects', async () => {
        const hop = (n: number) => ({ status: 302, headers: { location: `/hop${n + 1}` } })
        const { transport, sent } = scripted({
            'https://api.example.com/hop0': hop(0),
            'https://api.example.com/hop1': hop(1),
            'https://api.example.com/hop2': hop(2),
            'https://api.example.com/hop3': hop(3),
            'https://api.example.com/hop4': { body: 'too far' }
        })
        const error = await failure(
            createSafeFetch({ transport, policy, version: '0' })('https://api.example.com/hop0')
        )

        expect(error.message).toContain('more than 3 times')
        expect(sent).toHaveLength(4)
    })

    it('never follows https to http', async () => {
        const privateAccess = parseEgressAllowPrivate('ci.internal')
        const { transport } = scripted({
            'https://ci.internal/': { status: 301, headers: { location: 'http://ci.internal/' } }
        })
        const error = await failure(
            createSafeFetch({ transport, policy: { privateAccess }, version: '0' })('https://ci.internal/')
        )

        expect(error.message).toContain('from https to http')
    })

    it('drops credentials when a redirect leaves the origin, and keeps them inside it', async () => {
        const { transport, sent } = scripted({
            'https://api.example.com/a': { status: 307, headers: { location: '/b' } },
            'https://api.example.com/b': { status: 307, headers: { location: 'https://cdn.example.net/c' } },
            'https://cdn.example.net/c': { body: 'ok' }
        })

        await createSafeFetch({ transport, policy, version: '0' })('https://api.example.com/a', {
            method: 'POST',
            body: '{"a":1}',
            headers: {
                authorization: 'Bearer t',
                cookie: 's=1',
                'x-api-key': 'k',
                'content-type': 'application/json'
            },
            credentialHeaders: ['X-Api-Key']
        })

        const names = (i: number) => [...(sent[i]?.headers.keys() ?? [])].sort()

        expect(names(1)).toContain('authorization')
        expect(names(2)).not.toContain('authorization')
        expect(names(2)).not.toContain('cookie')
        expect(names(2)).not.toContain('x-api-key')
        // 307 keeps the method and body.
        expect(sent[2]).toMatchObject({ method: 'POST' })
        expect(new TextDecoder().decode(sent[2]?.body)).toBe('{"a":1}')
    })

    it('turns a POST into a GET without a body on 303', async () => {
        const { transport, sent } = scripted({
            'POST https://api.example.com/a': { status: 303, headers: { location: '/b' } },
            'GET https://api.example.com/b': { body: 'ok' }
        })

        await createSafeFetch({ transport, policy, version: '0' })('https://api.example.com/a', {
            method: 'POST',
            body: 'x',
            headers: { 'content-type': 'text/plain' }
        })
        expect(sent[1]).toMatchObject({ method: 'GET' })
        expect(sent[1]?.body).toBeUndefined()
        expect(sent[1]?.headers.get('content-type')).toBeNull()
    })

    it('caps the response size, by header and while reading', async () => {
        const endless = (async function* () {
            for (;;) {
                yield new Uint8Array(64 * 1024)
            }
        })()
        const { transport } = scripted({
            'https://api.example.com/declared': { headers: { 'content-length': String(2 ** 31) } },
            'https://api.example.com/endless': { body: endless }
        })
        const fetch = createSafeFetch({ transport, policy, version: '0' })

        expect(await failure(fetch('https://api.example.com/declared'))).toMatchObject({
            code: 'response_too_large'
        })
        expect(
            await failure(fetch('https://api.example.com/endless', { maxResponseBytes: 256 * 1024 }))
        ).toMatchObject({ code: 'response_too_large', message: 'api.example.com sent more than 256 KB.' })
    })

    it('without DNS (Workers) still refuses literals and metadata names, and passes host names on', async () => {
        const { transport, sent } = scripted({ 'https://api.example.com/': { body: 'ok' } })
        const fetch = createSafeFetch({ transport, policy, version: '0' })

        expect((await failure(fetch('https://[::ffff:127.0.0.1]/'))).code).toBe('egress_blocked')
        expect((await failure(fetch('https://metadata.google.internal/'))).code).toBe('egress_blocked')
        expect(await (await fetch('https://api.example.com/')).text()).toBe('ok')
        expect(sent[0]?.addresses).toEqual([])
    })

    it('refuses bodies it cannot send as bytes', async () => {
        const { transport } = scripted({})
        const error = await failure(
            createSafeFetch({ transport, policy, version: '0' })('https://api.example.com/', {
                method: 'POST',
                body: new Blob(['x'])
            })
        )

        expect(error.code).toBe('invalid_request')
    })

    it('sends nothing for a caller that already cancelled', async () => {
        const { transport, sent } = scripted({ 'https://api.example.com/': { body: 'ok' } })
        const error = await failure(
            createSafeFetch({ transport, policy, version: '0' })('https://api.example.com/', {
                signal: AbortSignal.abort()
            })
        )

        expect(error).toMatchObject({
            code: 'cancelled',
            options: { retryable: false, sentToProvider: 'no' }
        })
        expect(sent).toEqual([])
    })

    it('reports a caller cancelling mid-request as cancelled, not a retryable timeout', async () => {
        const { transport } = scripted({ 'https://api.example.com/slow': { hang: true } })
        const caller = new AbortController()
        const pending = createSafeFetch({ transport, policy, version: '0' })('https://api.example.com/slow', {
            signal: caller.signal
        })

        caller.abort()
        expect(await failure(pending)).toMatchObject({ code: 'cancelled', options: { retryable: false } })
    })

    it('reports its own deadline as a timeout', async () => {
        const { transport } = scripted({ 'https://api.example.com/slow': { hang: true } })

        expect(
            await failure(
                createSafeFetch({ transport, policy, version: '0' })('https://api.example.com/slow', {
                    timeoutMs: 20
                })
            )
        ).toMatchObject({ code: 'timeout', options: { retryable: true } })
    })

    describe('with fake timers', () => {
        afterEach(() => {
            vi.useRealTimers()
        })

        it('cleans up its timer and listener, and logs, when the body is refused', async () => {
            vi.useFakeTimers()
            const { transport } = scripted({})
            const logs: unknown[] = []
            const caller = new AbortController()
            const fetch = createSafeFetch({
                transport,
                policy,
                version: '0',
                log: { debug() {}, info: (_m, fields) => logs.push(fields), warn() {}, error() {} }
            })

            expect(
                await failure(
                    fetch('https://api.example.com/', {
                        method: 'POST',
                        body: new Blob(['x']),
                        signal: caller.signal
                    })
                )
            ).toMatchObject({ code: 'invalid_request' })
            expect(vi.getTimerCount()).toBe(0)
            expect(logs).toHaveLength(1)
        })
    })

    it('sets the Content-Type fetch would for text and form bodies, unless the caller did', async () => {
        const { transport, sent } = scripted({ 'POST https://api.example.com/token': { body: '{}' } })
        const fetch = createSafeFetch({ transport, policy, version: '0' })

        await fetch('https://api.example.com/token', {
            method: 'POST',
            body: new URLSearchParams({ grant_type: 'client_credentials' })
        })
        await fetch('https://api.example.com/token', { method: 'POST', body: 'hi' })
        await fetch('https://api.example.com/token', {
            method: 'POST',
            body: '{}',
            headers: { 'content-type': 'application/json' }
        })

        expect(sent.map((request) => request.headers.get('content-type'))).toEqual([
            'application/x-www-form-urlencoded;charset=UTF-8',
            'text/plain;charset=UTF-8',
            'application/json'
        ])
        expect(new TextDecoder().decode(sent[0]?.body)).toBe('grant_type=client_credentials')
    })

    it('turns a connection that breaks mid-body into a ConnectorError that says it was sent', async () => {
        const broken = (async function* () {
            yield new TextEncoder().encode('partial')
            throw new Error('aborted')
        })()
        const { transport } = scripted({ 'https://api.example.com/': { body: broken } })

        expect(
            await failure(createSafeFetch({ transport, policy, version: '0' })('https://api.example.com/'))
        ).toMatchObject({ code: 'unavailable', options: { sentToProvider: 'yes', retryable: true } })
    })

    it('does not quote a failure it did not expect', async () => {
        const thrown = new Error('bound-secret')
        const transport: Transport = { send: () => Promise.reject(thrown) }
        const error = await failure(
            createSafeFetch({ transport, policy, version: '0' })('https://api.example.com/')
        )

        expect(error).toMatchObject({
            message: 'The request to api.example.com failed unexpectedly.',
            options: {
                hint: expect.stringMatching(/happened before you try again.*proxy/),
                hintLooksFirst: true
            }
        })
        expect((error as Error).cause).toBe(thrown)
    })

    it('refuses a header HTTP does not allow before anything is sent, without quoting it', async () => {
        const { transport, sent } = scripted({})
        const error = await failure(
            createSafeFetch({ transport, policy, version: '0' })('https://api.example.com/', {
                headers: { authorization: 'Bearer bound-secret\nx' }
            })
        )

        expect(error).toMatchObject({
            code: 'invalid_request',
            message: 'The request cannot be sent: a header has a name or a value that HTTP does not allow.',
            options: {
                retryable: false,
                sentToProvider: 'no',
                hint: 'Check that the connection’s secrets have no line breaks or other control characters.'
            }
        })
        // The platform's error quotes the value: it is not kept, as a cause or otherwise.
        expect((error as Error).cause).toBeUndefined()
        expect(sent).toEqual([])
    })

    it.each(['\x01', '\x0b', '\x1f', '\x7f'])(
        'refuses a header with the control character %j, which Node would not send',
        async (character) => {
            const { transport, sent } = scripted({})
            const error = await failure(
                createSafeFetch({ transport, policy, version: '0' })('https://api.example.com/', {
                    headers: { authorization: `Bearer a${character}b` }
                })
            )

            expect(error).toMatchObject({ code: 'invalid_request', options: { sentToProvider: 'no' } })
            expect(sent).toEqual([])
        }
    )

    it('sends a header with a tab or a Latin-1 letter', async () => {
        const { transport, sent } = scripted({ 'https://api.example.com/': { body: 'ok' } })

        await createSafeFetch({ transport, policy, version: '0' })('https://api.example.com/', {
            headers: { 'x-note': 'a\tb é' }
        })

        expect(sent).toHaveLength(1)
    })

    it('keeps the cause of a failure on a redirect, which was sent', async () => {
        const cause = new Error('bound-secret')
        const lost = new ConnectorError(
            'unavailable',
            'Lost.',
            { retryable: true, sentToProvider: 'no', words: { id: 'egress.invalid_url' } },
            cause
        )
        let hop = 0
        const transport: Transport = {
            async send() {
                if (hop++ > 0) throw lost

                return {
                    status: 307,
                    statusText: '',
                    headers: new Headers({ location: '/next' }),
                    body: null,
                    cancel: () => {}
                }
            }
        }
        const error = await failure(
            createSafeFetch({ transport, policy, version: '0' })('https://api.example.com/')
        )

        expect(error).toMatchObject({ options: { sentToProvider: 'yes' } })
        expect((error as Error).cause).toBe(cause)
    })

    it('reports a malformed redirect as a ConnectorError', async () => {
        const { transport } = scripted({
            'https://api.example.com/': { status: 302, headers: { location: 'http://[bad' } }
        })

        expect(
            await failure(createSafeFetch({ transport, policy, version: '0' })('https://api.example.com/'))
        ).toMatchObject({
            code: 'invalid_request',
            message: 'api.example.com sent an invalid redirect.',
            options: { sentToProvider: 'yes', providerStatus: 302 }
        })
    })

    it('refuses a status outside 200–599 instead of crashing', async () => {
        const { transport } = scripted({ 'https://api.example.com/': { status: 999 } })

        expect(
            await failure(createSafeFetch({ transport, policy, version: '0' })('https://api.example.com/'))
        ).toMatchObject({ code: 'invalid_request', options: { providerStatus: 999, sentToProvider: 'yes' } })
    })

    it('hands a redirect back when asked, or refuses it with redirect: error', async () => {
        const { transport, sent } = scripted({
            'https://api.example.com/logs': {
                status: 302,
                headers: { location: 'https://blob.example.net/signed?sig=1' }
            }
        })
        const fetch = createSafeFetch({ transport, policy, version: '0' })

        for (const init of [{ redirect: 'manual' as const }, { followRedirects: 0 }]) {
            const response = await fetch('https://api.example.com/logs', init)

            expect(response.status).toBe(302)
            expect(response.headers.get('location')).toBe('https://blob.example.net/signed?sig=1')
        }

        expect(sent).toHaveLength(2)
        expect(
            (await failure(fetch('https://api.example.com/logs', { redirect: 'error' }))).message
        ).toContain('does not allow')
    })

    it('rejects a redirect without Location before reading the response body', async () => {
        let reads = 0
        const body = (async function* () {
            reads++
            yield new Uint8Array([0])
        })()
        const { transport, sent } = scripted({ 'POST https://api.example.com/': { status: 307, body } })
        const fetch = createSafeFetch({ transport, policy, version: '0' })
        expect(
            await failure(fetch('https://api.example.com/', { method: 'POST', redirect: 'error' }))
        ).toMatchObject({
            code: 'invalid_request',
            options: { providerStatus: 307, sentToProvider: 'yes' }
        })
        expect(reads).toBe(0)
        expect(sent).toHaveLength(1)
    })

    it('does not hold HEAD or 304 to the length of a body they never send', async () => {
        const { transport } = scripted({
            'HEAD https://releases.example.com/app.tar.gz': { headers: { 'content-length': '50000000' } },
            'GET https://releases.example.com/cached': {
                status: 304,
                headers: { 'content-length': '50000000' }
            }
        })
        const fetch = createSafeFetch({ transport, policy, version: '0' })

        expect(
            (await fetch('https://releases.example.com/app.tar.gz', { method: 'HEAD' })).headers.get(
                'content-length'
            )
        ).toBe('50000000')
        expect((await fetch('https://releases.example.com/cached')).status).toBe(304)
    })

    it.each([
        ['followRedirects', { followRedirects: Number.NaN }],
        ['followRedirects', { followRedirects: -1 }],
        ['followRedirects', { followRedirects: 1.5 }],
        ['maxResponseBytes', { maxResponseBytes: Number.NaN }],
        ['maxResponseBytes', { maxResponseBytes: 0 }],
        ['timeoutMs', { timeoutMs: Number.NaN }]
    ])('refuses a %s that would switch its limit off (%j)', async (name, init) => {
        const { transport, sent } = scripted({ 'https://api.example.com/': { body: 'ok' } })
        const error = await failure(
            createSafeFetch({ transport, policy, version: '0' })('https://api.example.com/', init)
        )

        expect(error).toMatchObject({ code: 'invalid_request', options: { sentToProvider: 'no' } })
        expect(error.message).toContain(name)
        expect(sent).toEqual([])
    })

    it('caps limits set too high at their ceilings', async () => {
        const endless = (async function* () {
            for (;;) {
                yield new Uint8Array(64 * 1024)
            }
        })()
        const { transport } = scripted({ 'https://api.example.com/': { body: endless } })

        expect(
            await failure(
                createSafeFetch({ transport, policy, version: '0' })('https://api.example.com/', {
                    maxResponseBytes: Number.POSITIVE_INFINITY
                })
            )
        ).toMatchObject({ code: 'response_too_large', message: 'api.example.com sent more than 8192 KB.' })
    })

    it("keeps the caller's own deadline a timeout, whenever it fires", async () => {
        const { transport } = scripted({ 'https://api.example.com/slow': { hang: true } })
        const fetch = createSafeFetch({ transport, policy, version: '0' })
        const caller = new AbortController()
        const pending = fetch('https://api.example.com/slow', { signal: caller.signal })

        caller.abort(new DOMException('deadline', 'TimeoutError'))
        expect(await failure(pending)).toMatchObject({ code: 'timeout', options: { retryable: true } })
        expect(
            await failure(
                fetch('https://api.example.com/slow', {
                    signal: AbortSignal.abort(new DOMException('x', 'TimeoutError'))
                })
            )
        ).toMatchObject({ code: 'timeout' })
    })
})
