// SPDX-License-Identifier: Apache-2.0
// The http.request executor against a fake target and, for what only the network does, SafeFetch over a
// fake transport (11 §18). Dispatch is at most once, and nothing sent may be kept or said.

import {
    base64UrlDecode,
    base64UrlEncode,
    ConnectorError,
    createSafeFetch,
    type DispatchPreview,
    type DispatchRequest,
    MASK,
    NO_PRIVATE_ACCESS,
    type Transport,
    type TransportResponse
} from '@grantgate/connector-sdk'
import {
    createTestContext,
    FakeNetworkFailure,
    type FakeServer,
    type TestContext,
    untold
} from '@grantgate/connector-sdk/testing'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { httpExecutor as inner } from './executor.ts'

/** Only what a test's transport, or its fake network and secrets, made comes without a name. */
const UNNAMED =
    /^(Said by the transport|Could not connect to the provider|The connection has no \w+ secret\. Add it)\.$/

/** Whatever a request fails with is read in the reader's language, and says no more there. */
const httpExecutor: typeof inner = (context) => {
    const executor = inner(context)
    const checked =
        <A extends unknown[], R>(call: ((...args: A) => Promise<R>) | undefined) =>
        async (...args: A): Promise<R> => {
            try {
                return await (call as (...args: A) => Promise<R>)(...args)
            } catch (error) {
                const { hint, words } = (error as ConnectorError).options ?? {}
                const { message } = error as Error
                if (words) expect(untold({ message, hint, words })).toEqual([])
                else expect(message).toMatch(UNNAMED)
                throw error
            }
        }

    return { ...executor, dispatch: checked(executor.dispatch), preview: checked(executor.preview) }
}

const RUN_ID = '0193d1f2-7a00-7000-8000-00000000c0de'
const TOKEN = 'grant_run_sentinelsentinel'
/** Holds what a URL or a form would write another way. */
const SECRET = 'Sentinel/secret+4f1c 9e=='
const BASIC = btoa(`deployer:${SECRET}`)

// What @grantgate/expression renders for a secret reference; a connector reads them by shape.
class SecretRef {
    name = 'API_TOKEN'
}
class SecretString {
    parts: (string | SecretRef)[] = []
}
const secret = (name = 'API_TOKEN') => Object.assign(new SecretRef(), { name })
const mixed = (...parts: (string | SecretRef)[]) => Object.assign(new SecretString(), { parts })

let ctx: TestContext
let answer: (request: Request) => Response | Promise<Response>

const target: FakeServer = { url: 'https://deploy.acme.example', fetch: async (request) => answer(request) }

const context = (config: unknown = { baseUrl: 'https://deploy.acme.example/api' }) =>
    createTestContext({
        fakes: [target],
        connection: { kind: 'http', config },
        secrets: {
            API_TOKEN: SECRET,
            API_USER: 'deployer',
            PADDED: ` ${SECRET} `,
            BROKEN: 'two\nlines',
            EMPTY: '  ',
            COLON_USER: 'ci:deploy',
            THAI: 'สวัสดี'
        }
    })

beforeEach(() => {
    answer = () => new Response(null, { status: 202 })
    ctx = context()
})

const grantContext = {
    v: 1 as const,
    runId: RUN_ID,
    runUrl: `https://grant.example.com/runs/${RUN_ID}`,
    callbackUrl: `https://grant.example.com/api/v1/runs/${RUN_ID}`,
    token: TOKEN
}

const request = (config: object = {}, more: Partial<DispatchRequest> = {}): DispatchRequest => ({
    run: {
        id: RUN_ID,
        number: 7,
        url: `https://grant.example.com/runs/${RUN_ID}`,
        actor: { id: 'u1', label: 'alice@example.com' },
        source: 'web'
    },
    release: { tag: 'v1.4.2' },
    action: { id: 'deploy', label: 'Deploy' },
    config: { path: '/deploys', ...config },
    mapping: { kind: 'json', value: { tag: 'v1.4.2', replicas: 3 } },
    grantContext,
    resultMode: 'callback',
    idempotencyKey: RUN_ID,
    ...more
})

const dispatch = (config?: object, more?: Partial<DispatchRequest>) =>
    httpExecutor(ctx).dispatch(request(config, more))

const sent = () => ctx.http.recorder.requests

async function failure(promise: Promise<unknown>): Promise<ConnectorError> {
    try {
        await promise
    } catch (error) {
        expect(error).toBeInstanceOf(ConnectorError)
        return error as ConnectorError
    }

    throw new Error('expected the dispatch to fail')
}

const json =
    (value: unknown, status = 200) =>
    () =>
        new Response(JSON.stringify(value), { status })

/** Everything of a failure or a result that may end up stored, shown or logged. */
const everything = (value: unknown) =>
    JSON.stringify([
        value,
        value instanceof ConnectorError && [value.message, value.options, String(value.cause)],
        ctx.logs
    ])

describe('the request', () => {
    it('is not sent with settings that are wrong, and says which by the saying publishing uses', async () => {
        const error = await dispatch({ method: 'HEAD' }).then(
            () => undefined,
            (thrown: ConnectorError) => thrown
        )

        expect(error?.options.words).toMatchObject({
            message: [{ id: 'http.settings_wrong' }, { id: 'executor.http.invalid_method' }]
        })
        expect(sent()).toEqual([])
    })

    it('goes under the base URL with the JSON body and the headers Grant always sends', async () => {
        const result = await dispatch()
        const [only] = sent()

        expect(result).toEqual({ externalRef: { id: RUN_ID }, state: { httpStatus: 202 } })
        expect(only).toMatchObject({
            method: 'POST',
            url: 'https://deploy.acme.example/api/deploys',
            redirect: 'manual',
            operation: 'dispatch',
            body: '{"tag":"v1.4.2","replicas":3}'
        })
        expect(only?.headers).toMatchObject({
            'content-type': 'application/json',
            'idempotency-key': RUN_ID,
            'x-grant-run-id': RUN_ID,
            // Nothing decompresses the answer, so none is asked for compressed.
            'accept-encoding': 'identity'
        })
        const context = base64UrlDecode(only?.headers['x-grant-context'] ?? '')

        expect(JSON.parse(new TextDecoder().decode(context))).toEqual(grantContext)
        expect(only?.headers.authorization).toBeUndefined()
    })

    it('writes whole numbers and timestamps as the renderer does', async () => {
        // What `render` leaves for a value that is one interpolation: a bigint, or a Date.
        const value = {
            n: 42n,
            big: 2n ** 64n,
            at: new Date('2026-01-02T03:04:05Z'),
            ms: new Date('2026-01-02T03:04:05.120Z'),
            list: [-1n, { n: 0n }]
        }
        const mapping = { kind: 'json', value: value as never } as const
        const flat = { kind: 'json', value: { ...value, list: [-1n] } as never } as const

        await dispatch({}, { mapping })
        await dispatch({ contentType: 'form' }, { mapping: flat })

        expect(sent().map((each) => each.body)).toEqual([
            '{"n":42,"big":18446744073709551616,"at":"2026-01-02T03:04:05Z","ms":"2026-01-02T03:04:05.120Z","list":[-1,{"n":0}]}',
            'n=42&big=18446744073709551616&at=2026-01-02T03%3A04%3A05Z&ms=2026-01-02T03%3A04%3A05.120Z&list=-1'
        ])
    })

    it.each([
        [undefined, 'https://deploy.acme.example/hooks/abc'],
        ['/', 'https://deploy.acme.example/hooks/abc/']
    ])('with path %j, sends to %s', async (path, url) => {
        ctx = context({ baseUrl: 'https://deploy.acme.example/hooks/abc' })
        await dispatch({ path })

        expect(sent()[0]?.url).toBe(url)
    })

    it('sends a form, or no body for GET, and no context once it is turned off', async () => {
        await dispatch(
            { contentType: 'form', includeGrantContext: false },
            { mapping: { kind: 'json', value: { tag: 'v 1&x', on: [true, 2], none: null } } }
        )
        await dispatch({ method: 'GET' }, { mapping: { kind: 'json', value: {} } })
        const [form, get] = sent()

        expect(form?.body).toBe('tag=v+1%26x&on=true&on=2&none=')
        expect(form?.headers['content-type']).toBe('application/x-www-form-urlencoded;charset=UTF-8')
        expect(form?.headers['x-grant-context']).toBeUndefined()
        expect(get).toMatchObject({ method: 'GET', body: '' })
        expect(get?.headers['content-type']).toBeUndefined()
    })

    it.each([
        [{ auth: { type: 'bearer', secret: secret() } }, 'authorization', `Bearer ${SECRET}`],
        [
            { auth: { type: 'basic', username: secret('API_USER'), secret: secret() } },
            'authorization',
            `Basic ${BASIC}`
        ],
        [{ auth: { type: 'header', name: 'X-Api-Key', secret: secret() } }, 'x-api-key', SECRET],
        [{ headers: { Authorization: mixed('Token ', secret()) } }, 'authorization', `Token ${SECRET}`],
        // Text is never looked up again: a value from an input cannot name a secret.
        [{ headers: { 'X-Note': '{{ secrets.API_TOKEN }}' } }, 'x-note', '{{ secrets.API_TOKEN }}']
    ])('sends %j', async (config, name, value) => {
        await dispatch(config)

        expect(sent()[0]?.headers[name]).toBe(value)
    })

    it.each([
        ['a literal secret', { auth: { type: 'bearer', secret: 'typed' } }, {}, /refer to a secret/],
        ['a header Grant sets', { headers: { Host: 'evil.example' } }, {}, /Header 1 of headers/],
        // Braces a run renders are text: not a template to fill in.
        [
            'a rendered pointer that is none',
            { runRef: { pointer: '/{{a~b}}' } },
            {},
            /runRef needs a JSON Pointer/
        ],
        [
            'a rendered link pointer that is none',
            { links: [{ label: 'L', pointer: '/{{~}}' }] },
            {},
            /links takes/
        ],
        ['a path off the base', { path: '/../admin' }, {}, /path/],
        ['a secret in the path', { path: secret() }, {}, /path/],
        ['a line break from an input', { headers: { 'X-N': 'a\r\nX-Evil: 1' } }, {}, /Header 1 of headers/],
        ['text outside Latin-1', { headers: { 'X-N': 'สวัสดี' } }, {}, /Header 1 of headers/],
        ['a secret with a line break', { auth: { type: 'bearer', secret: secret('BROKEN') } }, {}, /BROKEN/],
        ['an empty secret', { auth: { type: 'bearer', secret: secret('EMPTY') } }, {}, /EMPTY/],
        [
            'a line break in a user name',
            { auth: { type: 'basic', username: 'a\nb', secret: secret() } },
            {},
            /line/
        ],
        [
            'a user name with a colon',
            { auth: { type: 'basic', username: 'a:b', secret: secret() } },
            {},
            /colon/
        ],
        [
            'a line break beside a basic password',
            { auth: { type: 'basic', username: 'ci', secret: mixed('a\n', secret()) } },
            {},
            /line break/
        ],
        ['a secret in the body', {}, { mapping: { kind: 'json', value: { k: secret() } } }, /body/],
        ['string inputs', {}, { mapping: { kind: 'inputs', values: {} } }, /JSON/],
        [
            'a date that is none',
            {},
            { mapping: { kind: 'json', value: { at: new Date('x') } as never } },
            /body/
        ],
        [
            'a colon in a user name kept as a secret',
            { auth: { type: 'basic', username: secret('COLON_USER'), secret: secret() } },
            {},
            /colon/
        ],
        ['a secret a header cannot carry', { headers: { 'X-N': secret('THAI') } }, {}, /Header 1 of headers/],
        [
            'a secret auth’s header cannot carry',
            { auth: { type: 'header', name: 'X-Key', secret: secret('THAI') } },
            {},
            /The header auth\.name names cannot be sent/
        ],
        [
            'a link label with an invisible character',
            { links: [{ label: 'a\u202e', pointer: '/u' }] },
            {},
            /label/
        ],
        ['a GET with a body', { method: 'GET' }, {}, /GET/],
        [
            'a nested form',
            { contentType: 'form' },
            { mapping: { kind: 'json', value: { a: { b: 1 } } } },
            /form/
        ],
        ['no grant context', {}, { grantContext: undefined }, /grant_context/]
    ] as [string, object, Partial<DispatchRequest>, RegExp][])(
        'refuses %s before anything is sent',
        async (_, config, more, message) => {
            const error = await failure(dispatch(config, more))

            expect(error.options).toMatchObject({ sentToProvider: 'no', retryable: false })
            expect(error.message).toMatch(message)
            // What is wrong, and what to do about it.
            expect(error.options.hint).toMatch(/\w/)
            expect(everything(error)).not.toContain('Sentinel')
            expect(sent()).toEqual([])
        }
    )

    it('refuses a missing secret and a connection without a base URL before anything is sent', async () => {
        const missing = await failure(dispatch({ auth: { type: 'bearer', secret: secret('ABSENT') } }))

        expect(missing).toMatchObject({ code: 'auth_failed', options: { sentToProvider: 'no' } })
        ctx = context({})
        expect((await failure(dispatch())).message).toMatch(/base URL/)
    })
})

describe('an answer that is not success', () => {
    it.each([
        [400, 'invalid_request', 'yes'],
        [401, 'auth_failed', 'yes'],
        [403, 'permission_denied', 'yes'],
        [404, 'not_found', 'yes'],
        [409, 'conflict', 'yes'],
        [422, 'invalid_request', 'yes'],
        // Not `rate_limited`: core would send that again by itself.
        [429, 'unavailable', 'yes'],
        [500, 'unavailable', 'unknown'],
        [503, 'unavailable', 'unknown'],
        [301, 'unknown', 'unknown'],
        [302, 'unknown', 'unknown'],
        [307, 'unknown', 'unknown'],
        [308, 'unknown', 'unknown']
    ])('%i is %s, sent %s, and never sent again', async (status, code, sentToProvider) => {
        answer = () =>
            new Response(`no: ${SECRET} ${TOKEN}`, {
                status,
                headers: { location: 'https://evil.example/', 'retry-after': '1' }
            })
        const error = await failure(dispatch({ auth: { type: 'bearer', secret: secret() } }))

        expect(error).toMatchObject({
            code,
            options: { sentToProvider, retryable: false, providerStatus: status }
        })
        expect(error.options.providerMessage).toBeUndefined()
        expect(everything(error)).not.toMatch(/Sentinel|grant_run_/)
        expect(sent()).toHaveLength(1)
    })

    // What says to look first says so of itself, for core to keep it over its own.
    it.each([
        [409, /^Check at \S+ whether anything started before you run the action again\.$/],
        [502, /^Check at \S+ whether anything started before you run the action again\.$/],
        [302, /^Check at \S+ whether anything started .* Use the address that answers/],
        [200, /^Check at \S+ whether anything started .* add it to success\.statusCodes\.$/]
    ])('says to look first after a %i', async (status, hint) => {
        answer = () => new Response(null, { status })

        const { options } = await failure(dispatch({ success: { statusCodes: [201] } }))

        expect(options.hintLooksFirst).toBe(true)
        expect(options.hint).toMatch(hint)
    })

    it.each([400, 404, 429])('says what to fix after a %i, and nothing of looking', async (status) => {
        answer = () => new Response(null, { status })

        const { options } = await failure(dispatch())

        expect(options).not.toHaveProperty('hintLooksFirst')
        expect(options.hint).not.toMatch(/before you run/)
    })

    it('counts only the statuses success.statusCodes names', async () => {
        answer = () => new Response(null, { status: 200 })
        expect(await failure(dispatch({ success: { statusCodes: [201] } }))).toMatchObject({
            code: 'unknown',
            options: { sentToProvider: 'unknown', retryable: false }
        })

        answer = () => new Response(null, { status: 303, headers: { location: '/done' } })
        await expect(dispatch({ success: { statusCodes: [303] } })).resolves.toHaveProperty('externalRef')
        answer = () => new Response(null, { status: 204 })
        await expect(dispatch({ success: { statusCodes: '200-204' } })).resolves.toHaveProperty('state')
        expect(sent()).toHaveLength(3)
    })
})

describe('what the network does', () => {
    const PUBLIC = async () => ['93.184.216.34']
    const later = <T>(ms: number, value: T) => new Promise<T>((done) => setTimeout(() => done(value), ms))
    const fail = (code: 'unavailable' | 'timeout' | 'cancelled', sentToProvider: 'no' | 'unknown') =>
        new ConnectorError(code, 'Said by the transport.', { retryable: true, sentToProvider })
    const aborted = (signal: AbortSignal, error: Error = fail('timeout', 'unknown')) =>
        new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(error)))
    const answered = (body: AsyncIterable<Uint8Array> | null, headers = {}): TransportResponse => ({
        status: 200,
        statusText: 'OK',
        headers: new Headers(headers),
        body,
        cancel: () => {}
    })
    const broken = async function* () {
        yield new Uint8Array(1)
        throw new Error(`reset while reading ${SECRET}`)
    }

    /** The real SafeFetch, so its refusals and limits are the real ones. */
    const over = (send: Transport['send'], resolve: Transport['resolve'] = PUBLIC, signal = ctx.signal) => {
        ctx = {
            ...ctx,
            signal,
            http: createSafeFetch({
                transport: { resolve, send },
                policy: { privateAccess: NO_PRIVATE_ACCESS },
                version: 'test'
            }) as TestContext['http']
        }
    }

    it.each([
        ['DNS fails', 'unavailable', () => Promise.reject(fail('unavailable', 'no')), undefined],
        ['the connection is refused', 'unavailable', PUBLIC, () => Promise.reject(fail('unavailable', 'no'))],
        ['it times out first', 'timeout', () => later(40, ['93.184.216.34']), undefined]
    ] as const)('%s: nothing was sent, so it may be tried again', async (_, code, resolve, send) => {
        over(send ?? (() => Promise.reject(new Error('not reached'))), resolve)

        expect(await failure(dispatch({ timeoutMs: 10 }))).toMatchObject({
            code,
            options: { sentToProvider: 'no', retryable: true }
        })
        expect(await failure(dispatch({ timeoutMs: 10, retryOnConnectError: false }))).toMatchObject({
            options: { sentToProvider: 'no', retryable: false }
        })
    })

    it('does not try again what the egress policy or the caller stopped before it left', async () => {
        const unreached = () => Promise.reject(new Error('not reached'))

        over(unreached, async () => ['10.0.0.1'])
        expect(await failure(dispatch())).toMatchObject({
            code: 'egress_blocked',
            options: { sentToProvider: 'no', retryable: false }
        })
        over(unreached, PUBLIC, AbortSignal.abort())
        expect(await failure(dispatch())).toMatchObject({
            code: 'cancelled',
            options: { sentToProvider: 'no', retryable: false }
        })
    })

    type Send = (caller: AbortController) => Transport['send']

    it.each([
        ['no answer comes in time', 'timeout', () => (r) => aborted(r.signal)],
        [
            'the answer stops in time',
            'timeout',
            () => async (r) =>
                answered(
                    (async function* () {
                        yield* []
                        await aborted(r.signal, new Error('stream destroyed'))
                    })()
                )
        ],
        ['the answer breaks', 'unavailable', () => async () => answered(broken())],
        [
            'the answer is too large',
            'response_too_large',
            () => async () => answered(null, { 'content-length': String(2 * 1024 * 1024) })
        ],
        [
            'the caller cancels',
            'cancelled',
            (caller) => async () => {
                caller.abort()
                throw fail('cancelled', 'unknown')
            }
        ],
        ['something unforeseen is thrown', 'unknown', () => () => Promise.reject(new Error(`bad ${SECRET}`))]
    ] as [string, string, Send][])(
        '%s: it may have arrived, so it is never sent again',
        async (when, code, send) => {
            const caller = new AbortController()

            over(send(caller), PUBLIC, caller.signal)
            const error = await failure(
                dispatch({ timeoutMs: 20, auth: { type: 'bearer', secret: secret() } })
            )

            expect(error).toMatchObject({
                code,
                options: { sentToProvider: 'unknown', retryable: false, hintLooksFirst: true }
            })
            expect(error.options.hint).toMatch(/before you run/)
            // What SafeFetch said keeps its name beside the advice: a test transport's own errors have none.
            const hint = [{ id: 'http.check_first' }]
            expect(error.options.words).toMatchObject({ hint })
            const theirs = ['no answer comes in time', 'the caller cancels'].includes(when)
            expect(Object.keys(error.options.words ?? {}).includes('message')).toBe(!theirs)
            expect(everything(error)).not.toContain('Sentinel')
        }
    )

    it('reads a fake target the same way', async () => {
        answer = () => Promise.reject(new FakeNetworkFailure('connect'))
        expect((await failure(dispatch())).options).toMatchObject({ sentToProvider: 'no', retryable: true })
        answer = () => Promise.reject(new FakeNetworkFailure('timeout'))
        expect((await failure(dispatch())).options).toMatchObject({
            sentToProvider: 'unknown',
            retryable: false
        })
    })
})

describe('what is kept of the answer', () => {
    const taking = {
        runRef: { pointer: '/run/id', urlPointer: '/run/a~1b' },
        links: [
            { label: 'Logs', pointer: '/list/0' },
            { label: 'Diff', pointer: '/list/1' }
        ]
    }

    it('takes the run reference and links the pointers name', async () => {
        answer = json({
            run: { id: 42, 'a/b': 'https://ci.acme.example/runs/42' },
            list: ['https://ci.acme.example/logs', 'https://ci.acme.example/diff?from=v1']
        })

        expect(await dispatch(taking)).toEqual({
            externalRef: { id: '42', url: 'https://ci.acme.example/runs/42' },
            state: {
                httpStatus: 200,
                links: [
                    { label: 'Logs', url: 'https://ci.acme.example/logs' },
                    { label: 'Diff', url: 'https://ci.acme.example/diff?from=v1' }
                ]
            }
        })
    })

    it('keeps an accepted request accepted when the answer lacks what it points at', async () => {
        answer = () => new Response('<html>ok</html>', { status: 201 })

        expect(await dispatch(taking)).toEqual({
            externalRef: { id: RUN_ID },
            state: { httpStatus: 201, missing: ['runRef', 'runRef.urlPointer', 'links[0]', 'links[1]'] },
            // The note allows for both: not there, or held back.
            note: expect.stringMatching(/accepted.*missing.*or withheld because it matched/)
        })
    })

    it('stores nothing that was sent, however the target echoes it back', async () => {
        answer = (received) => {
            const context = received.headers.get('x-grant-context')

            return json({
                run: { id: received.headers.get('authorization'), 'a/b': `https://x.test/?k=${context}` },
                list: [
                    `https://x.test/?t=${encodeURIComponent(SECRET)}`,
                    `https://x.test/${TOKEN.toUpperCase()}`
                ]
            })()
        }

        for (const auth of [
            { type: 'bearer', secret: secret() },
            { type: 'basic', username: secret('API_USER'), secret: secret() }
        ]) {
            const result = await dispatch({ ...taking, auth })

            expect(result.externalRef).toEqual({ id: RUN_ID })
            expect(result.state).not.toHaveProperty('links')
            expect(everything(result)).not.toMatch(/sentinel|grant_run_|x\.test/i)
            expect(everything(result)).not.toContain(BASIC)
        }
    })

    const basic = { auth: { type: 'basic', username: secret('API_USER'), secret: secret() } }

    it.each([
        ['the basic pair without its padding', basic, BASIC.replace(/=+$/, '')],
        ['the basic pair in a URL', basic, `https://x.test/?a=${encodeURIComponent(BASIC)}`],
        ['a user name that is a secret', basic, 'https://x.test/u/deployer'],
        [
            'a secret from inside a composed header, as a form writes it',
            { headers: { 'X-Auth': mixed('Token ', secret(), ';v=1') } },
            `https://x.test/?h=${new URLSearchParams({ h: `Token ${SECRET};v=1` })}`
        ]
    ])('stores nothing of %s', async (_, config, echo) => {
        answer = json({ run: { id: echo }, list: [echo] })
        const result = await dispatch({ ...taking, ...config })

        expect(result.externalRef).toEqual({ id: RUN_ID })
        expect(result.state).not.toHaveProperty('links')
    })

    it('knows a secret with spaces around it in the form that travels', async () => {
        // A header's value is trimmed, so the target sees, and may echo, the secret without them.
        answer = json({ run: { id: SECRET } })
        const result = await dispatch({
            ...taking,
            auth: { type: 'header', name: 'X-Key', secret: secret('PADDED') }
        })

        expect(result.externalRef).toEqual({ id: RUN_ID })
    })
})

describe('a preview (US-024)', () => {
    const preview = (config?: object, more?: Partial<DispatchRequest>) =>
        httpExecutor(ctx).preview?.(request(config, more)) as Promise<DispatchPreview>
    const contextWith = (token: string) => base64UrlEncode(JSON.stringify({ ...grantContext, token }))

    /** What was received, with the mask wherever a secret or a credential went. */
    const masked = (headers: Record<string, string>) =>
        Object.fromEntries(
            Object.entries(headers).map(([name, value]) => [
                name,
                value
                    .replaceAll(BASIC, MASK)
                    .replaceAll(btoa(`ci:${SECRET}`), MASK)
                    .replaceAll(SECRET, MASK)
                    .replaceAll(contextWith(TOKEN), contextWith(MASK))
            ])
        )

    it.each<[string, object, Partial<DispatchRequest>]>([
        ['no auth', {}, {}],
        [
            'a bearer token and headers of both sorts',
            {
                auth: { type: 'bearer', secret: secret() },
                headers: { 'X-Plain': ' as written ', 'X-Mixed': mixed('token=', secret(), ';v=1') }
            },
            {}
        ],
        ['basic auth', { auth: { type: 'basic', username: 'ci', secret: secret() } }, {}],
        ['a header of its own', { auth: { type: 'header', name: 'X-Api-Key', secret: secret() } }, {}],
        [
            'a form without the context',
            { contentType: 'form', includeGrantContext: false, path: '/deploys?to=a%20b&x=1' },
            { mapping: { kind: 'json', value: { tag: 'v 1&x', on: [true, 2] } } }
        ],
        ['GET', { method: 'GET' }, { mapping: { kind: 'none' } }]
    ])('shows what is then sent, with %s', async (_, config, more) => {
        const shown = await preview(config, more)

        await dispatch(config, more)
        const received = sent()[0]

        expect(shown.request.method).toBe(received?.method)
        expect(shown.request.url).toBe(received?.url)
        expect(shown.request.headers).toEqual(masked(received?.headers ?? {}))
        expect(shown.request.body ?? '').toBe(received?.body)
    })

    it('reads no secret, sends nothing and holds none of what a send would', async () => {
        const read = vi.fn(async (): Promise<never> => {
            throw new Error('a preview read a secret')
        })

        ctx.secrets = { get: read, getOptional: read }
        const shown = await preview({
            auth: { type: 'basic', username: secret('API_USER'), secret: secret() },
            headers: { 'X-Mixed': mixed('token=', secret('PADDED')), 'X-Absent': secret('ABSENT') }
        })

        expect(read).not.toHaveBeenCalled()
        expect(sent()).toEqual([])
        expect(ctx.logs).toEqual([])
        expect(shown.request.headers).toMatchObject({
            authorization: `Basic ${MASK}`,
            'x-mixed': `token=${MASK}`,
            'x-absent': MASK,
            'x-grant-context': contextWith(MASK)
        })
        expect(shown.secrets.toSorted()).toEqual(['ABSENT', 'API_TOKEN', 'API_USER', 'PADDED'])
        expect(shown.notes).toEqual([])

        for (const never of [SECRET, BASIC, TOKEN, contextWith(TOKEN), 'unread']) {
            expect(JSON.stringify(shown)).not.toContain(never)
        }
    })

    it('shows a credential as the mask alone, whatever is written around its secret', async () => {
        const bearer = await preview({ auth: { type: 'bearer', secret: mixed('v1.', secret()) } })
        const named = await preview({
            auth: { type: 'header', name: 'X-Key', secret: mixed('k=', secret()) }
        })

        expect(bearer.request.headers.authorization).toBe(`Bearer ${MASK}`)
        expect(named.request.headers['x-key']).toBe(MASK)
    })

    it.each([
        ['a GET with a body', { method: 'GET' }, /A GET request sends no body/],
        ['a literal secret', { auth: { type: 'bearer', secret: 'typed' } }, /refer to a secret/],
        ['a user name with a colon', { auth: { type: 'basic', username: 'a:b', secret: secret() } }, /colon/]
    ])('fails as a send would for %s', async (_, config, message) => {
        const shown = await failure(preview(config))
        const real = await failure(dispatch(config))

        expect(shown.message).toMatch(message)
        expect(shown.message).toBe(real.message)
        expect(shown.options.sentToProvider).toBe('no')
        expect(sent()).toEqual([])
    })
})
