// SPDX-License-Identifier: Apache-2.0
// The app-wide error handler, on the real app: what a failure no route handled answers and logs.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { pino } from 'pino'
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'
import type { AppOptions } from './app.ts'
import { fakeAuth } from './auth.fixtures.ts'
import { serveDashboard } from './dashboard.ts'
import { createDescribedApp as createApp } from './openapi.fixtures.ts'

const BASE = 'https://grant.test'
const RUN = '01900000-0000-7000-8000-000000000001'
const SECRET = 'bound-secret@acme.test'
const REQUEST_ID = '01900000-0000-7000-8000-00000000000e'
const PROBLEM = {
    type: 'https://docs.grantgate.dev/errors/internal',
    title: 'Could not complete the request',
    status: 500,
    detail: 'Something went wrong on the server. If this request makes a change, it may or may not have been saved, so check before sending it again. If this keeps happening, give your administrator the request id 01900000-0000-7000-8000-00000000000e.',
    code: 'internal',
    words: { id: 'internal', params: { requestId: REQUEST_ID } },
    requestId: REQUEST_ID
}

class DrizzleQueryError extends Error {}
class SqliteError extends Error {}

const coded = (code: unknown) => Object.assign(new SqliteError(`driver: ${SECRET}`), { code })
const wrapped = (code: unknown) =>
    new DrizzleQueryError(`Failed query: select 1\nparams: ${SECRET}`, { cause: coded(code) })

let consoleError: MockInstance
let lines: string[]
let failure: Error

const fail = async (): Promise<never> => {
    throw failure
}
const clock = { now: () => new Date() }

function app(options: Partial<AppOptions> = {}, auth: object = {}) {
    const log = pino({ base: null, timestamp: false }, { write: (line: string) => lines.push(line) })
    return createApp({
        version: 'test',
        baseUrl: BASE,
        log,
        requestIds: { next: () => REQUEST_ID },
        // The callback routes answer their own read failures; checking the token is outside that.
        runs: {
            results: { getRunDetail: async () => undefined },
            tokens: { verify: fail },
            clock,
            ids: {}
        } as never,
        identity: {
            auth: { ...fakeAuth(new Map()), getSession: fail, handler: fail, ...auth },
            providers: [],
            passkey: false,
            setup: { setup: { getSetupState: fail } } as never,
            projects: { store: {} as never, clock, ids: {} as never },
            runStart: { store: {} as never, clock, ids: {} as never },
            runDecisions: { store: {} as never, clock, ids: {} as never }
        },
        ...options
    })
}

const send = (target: Hono, method: string, path: string) =>
    target.request(`${BASE}${path}`, {
        method,
        headers: { origin: BASE, authorization: `Bearer grant_run_${'a'.repeat(43)}` },
        ...(method === 'POST' && { body: SECRET })
    })

const logged = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>)

/** The whole entry, so that a field too many fails as much as a field too few. */
const entry = (fields: object) => ({
    level: 50,
    requestId: REQUEST_ID,
    method: 'GET',
    route: '/api/v1/meta',
    ...fields,
    msg: 'a request failed without being handled'
})

async function expectProblem(response: Response, instance: string) {
    expect(response.status).toBe(500)
    expect(response.headers.get('content-type')).toBe('application/problem+json')
    expect(response.headers.get('x-request-id')).toBe(REQUEST_ID)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const text = await response.text()
    expect(text).not.toContain(SECRET)
    expect(JSON.parse(text)).toEqual({ ...PROBLEM, instance })
}

beforeEach(() => {
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    lines = []
    failure = wrapped('SQLITE_BUSY')
})

afterEach(() => {
    vi.restoreAllMocks()
})

describe('a failure no route handled', () => {
    it.each([
        ['starting a run', 'POST', '/api/v1/runs', '/api/v1/runs'],
        ['deciding on a run', 'POST', `/api/v1/runs/${RUN}/approve`, '/api/v1/runs/:runId/approve'],
        ['reading the signed-in person', 'GET', '/api/v1/me', '/api/v1/me'],
        ['listing projects', 'GET', '/api/v1/projects', '/api/v1/projects'],
        ['the public runtime config', 'GET', '/api/v1/meta', '/api/v1/meta'],
        ['a run callback', 'POST', `/api/v1/runs/${RUN}/finish`, '/api/v1/runs/:runId/finish'],
        ['the sign-in wrapper rejecting', 'GET', '/api/auth/reset-password/a-token', '/api/auth/*']
    ])('answers a problem and logs one safe entry: %s', async (_, method, path, route) => {
        await expectProblem(await send(app(), method, `${path}?token=${SECRET}`), path)

        const names = { errorName: 'DrizzleQueryError', causeName: 'SqliteError', code: 'SQLITE_BUSY' }
        expect(logged()).toEqual([entry({ method, route, ...names })])
        expect(consoleError).not.toHaveBeenCalled()
    })

    it.each([
        ['a SQLite code', () => coded('SQLITE_CONSTRAINT_UNIQUE'), 'SQLITE_CONSTRAINT_UNIQUE'],
        ['a SQLSTATE', () => coded('23505'), '23505'],
        ['a wrapped SQLSTATE', () => wrapped('57P01'), '57P01'],
        ['a code two causes down', () => new Error(SECRET, { cause: wrapped('23505') }), '23505'],
        ['a refused connection', () => wrapped('ECONNREFUSED'), 'ECONNREFUSED'],
        ['a broken pipe', () => coded('EPIPE'), 'EPIPE'],
        ['a name not found', () => coded('ENOTFOUND'), 'ENOTFOUND'],
        ['another Node code', () => coded('ERR_INVALID_ARG_TYPE'), undefined],
        ['a code with more around it', () => wrapped(`SQLITE_FULL ${SECRET}`), undefined],
        ['a code that is not text', () => coded([SECRET]), undefined],
        ['no code', () => new Error(SECRET), undefined]
    ])('logs a driver code only in a known shape: %s', async (_, error, code) => {
        failure = error()

        await expectProblem(await send(app(), 'GET', '/api/v1/meta'), '/api/v1/meta')

        expect(logged()[0]?.code).toBe(code)
        expect(lines.join('')).not.toContain(SECRET)
        expect(consoleError).not.toHaveBeenCalled()
    })

    const throwing = {
        get: () => {
            throw new Error(SECRET)
        }
    }
    const whole = { errorName: 'DrizzleQueryError', causeName: 'SqliteError', code: '23505' }
    const named = (name: string) => {
        class Renamed extends Error {}
        Object.defineProperty(Renamed, 'name', { value: name })
        return new Renamed(SECRET)
    }

    it.each([
        ['a code getter', () => Object.defineProperty(wrapped('23505'), 'code', throwing), whole],
        [
            'a cause getter',
            () => Object.defineProperty(coded('23505'), 'cause', throwing),
            { errorName: 'SqliteError', code: '23505' }
        ],
        [
            'a constructor getter',
            () => Object.defineProperty(wrapped('23505'), 'constructor', throwing),
            whole
        ],
        ['its constructor overwritten', () => Object.assign(wrapped('23505'), { constructor: {} }), whole],
        [
            'a class whose constructor cannot be read',
            () => {
                class Broken extends Error {}
                Object.defineProperty(Broken.prototype, 'constructor', throwing)
                return Object.assign(new Broken(SECRET), { code: '23505' })
            },
            { code: '23505' }
        ],
        ['a proxy', () => new Proxy(wrapped('23505'), throwing), { errorName: 'DrizzleQueryError' }],
        ['a class name that is no identifier', () => named(`Error ${SECRET}`), {}],
        ['a class name too long', () => named('E'.repeat(65)), {}],
        [
            'a cause that is itself',
            () => {
                const error = wrapped(undefined)
                return Object.assign(error, { cause: error })
            },
            { errorName: 'DrizzleQueryError', causeName: 'DrizzleQueryError' }
        ]
    ])('loses only the field it cannot read: %s', async (_, error, fields) => {
        failure = error()

        await expectProblem(await send(app(), 'GET', '/api/v1/meta'), '/api/v1/meta')

        expect(logged()).toEqual([entry(fields)])
        expect(consoleError).not.toHaveBeenCalled()
    })

    it('answers a HEAD request with the status and headers alone', async () => {
        const response = await send(app(), 'HEAD', '/api/v1/meta')

        expect([response.status, response.headers.get('x-request-id')]).toEqual([500, REQUEST_ID])
        expect(await response.text()).toBe('')
        expect(logged()[0]?.method).toBe('HEAD')
    })

    it('writes the same fields to console.error without a logger, with a UUIDv7 of its own', async () => {
        const target = app({ log: undefined, requestIds: undefined })

        const response = await send(target, 'GET', '/api/v1/meta')

        const requestId = response.headers.get('x-request-id')
        expect(requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
        expect(consoleError.mock.calls.map(([line]) => JSON.parse(line as string))).toEqual([
            {
                requestId,
                method: 'GET',
                route: '/api/v1/meta',
                errorName: 'DrizzleQueryError',
                causeName: 'SqliteError',
                code: 'SQLITE_BUSY',
                msg: 'a request failed without being handled'
            }
        ])
    })

    it('still answers when the logger fails, without repeating why', async () => {
        const log = {
            error: () => {
                throw new Error(SECRET)
            }
        }

        await expectProblem(await send(app({ log }), 'GET', '/api/v1/meta'), '/api/v1/meta')

        expect(consoleError.mock.calls).toEqual([
            ['Grant could not log a failed request. Check the log destination.']
        ])
    })

    it('keeps a refreshed session cookie, as other errors do', async () => {
        const headers = new Headers({ 'set-cookie': 'refreshed=1' })
        const target = app({}, { getSession: async () => ({ session: {}, headers }), organizations: fail })

        const response = await send(target, 'GET', '/api/v1/projects')

        expect(response.headers.getSetCookie()).toEqual(['refreshed=1'])
        await expectProblem(response, '/api/v1/projects')
    })

    const described = {
        'accept-ranges': 'bytes',
        'content-disposition': 'attachment',
        'content-encoding': 'gzip',
        'content-language': 'en',
        'content-length': '5',
        'content-location': '/short',
        'content-range': 'bytes 0-4/5',
        etag: '"v1"',
        expires: 'Thu, 01 Jan 2099 00:00:00 GMT',
        'last-modified': 'Thu, 01 Jan 2026 00:00:00 GMT'
    }

    it.each([
        ['unread', () => {}],
        ['being read', (response: Response) => void response.body?.getReader()]
    ])('replaces an answer already made, its body %s', async (_, take) => {
        const target = app()
        target.use('/late', async (c, next) => {
            await next()
            take(c.res)
            throw failure
        })
        target.get('/late', (c) => {
            c.header('set-cookie', 'a=1', { append: true })
            c.header('set-cookie', 'b=2', { append: true })
            return c.body('short', 200, { ...described, 'cache-control': 'public, max-age=60' })
        })

        const response = await send(target, 'GET', '/late')

        expect(Object.keys(described).filter((name) => response.headers.has(name))).toEqual([])
        expect(response.headers.getSetCookie()).toEqual(['a=1', 'b=2'])
        await expectProblem(response, '/late')
    })
})

describe('what the handler leaves as it was', () => {
    const answerTo = async (target: Hono, thrown: () => Error) => {
        target.get('/thrown', (c) => {
            c.header('x-before', 'kept')
            throw thrown()
        })
        const response = await target.request('/thrown')

        return [response.status, Object.fromEntries(response.headers), await response.text()] as const
    }
    const own = (status: 409 | 503) =>
        new HTTPException(status, { res: new Response('later', { headers: { a: 'b' } }) })

    it.each([
        ['a message', () => new HTTPException(418, { message: 'short and stout' })],
        ['a response', () => own(409)]
    ])('sends a 4xx HTTPException with %s as Hono does', async (_, thrown) => {
        expect(await answerTo(app(), thrown)).toEqual(await answerTo(new Hono(), thrown))
        expect(lines).toEqual([])
        expect(consoleError).not.toHaveBeenCalled()
    })

    it('sends and logs a 5xx HTTPException that has its own response', async () => {
        const [status, headers, body] = await answerTo(new Hono(), () => own(503))

        expect(await answerTo(app(), () => own(503))).toEqual([
            status,
            { ...headers, 'x-request-id': REQUEST_ID },
            body
        ])
        expect(logged()).toEqual([entry({ route: '/thrown', errorName: 'HTTPException' })])
    })

    class Unsendable extends HTTPException {
        override getResponse(): Response {
            throw new Error(SECRET)
        }
    }

    it.each([
        ['a 5xx with a message alone', () => new HTTPException(503, { message: SECRET }), 'HTTPException'],
        ['one that cannot be sent', () => new Unsendable(409), 'Unsendable'],
        [
            'an error that only looks like one',
            () => Object.assign(new Error(SECRET), { getResponse: () => new Response(SECRET) }),
            'Error'
        ]
    ])('answers the problem for %s', async (_, thrown, errorName) => {
        const target = app()
        target.get('/thrown', () => {
            throw thrown()
        })

        await expectProblem(await target.request('/thrown'), '/thrown')

        expect(logged()).toEqual([entry({ route: '/thrown', errorName })])
    })

    it('answers the problem when a shared response has been read already', async () => {
        const shared = own(409)
        const target = app()
        target.get('/thrown', () => {
            throw shared
        })

        expect(await (await target.request('/thrown')).text()).toBe('later')
        await expectProblem(await target.request('/thrown'), '/thrown')
        expect(logged()).toEqual([entry({ route: '/thrown', errorName: 'HTTPException' })])
    })

    it('leaves the 404, the dashboard files and the fallback, and names the API route that failed', async () => {
        const root = mkdtempSync(join(tmpdir(), 'grant-web-'))
        writeFileSync(join(root, 'index.html'), '<!doctype html>dashboard')
        writeFileSync(join(root, 'app.js'), 'script')

        try {
            const unknown = await app().request('/api/v1/nope')
            expect([unknown.status, await unknown.text()]).toEqual([404, '404 Not Found'])

            const target = app()
            // As main.ts adds them.
            serveDashboard(target, root)

            expect(await (await target.request('/app.js')).text()).toBe('script')
            expect(await (await target.request('/projects/web')).text()).toBe('<!doctype html>dashboard')

            for (const path of ['/api/v1/nope', '/hooks/nope', '/internal/nope']) {
                const nothing = await target.request(path)
                expect([nothing.status, await nothing.text()]).toEqual([404, '404 Not Found'])
            }

            expect(lines).toEqual([])

            await expectProblem(await send(target, 'GET', '/api/v1/me'), '/api/v1/me')
            expect(logged()[0]?.route).toBe('/api/v1/me')
        } finally {
            rmSync(root, { recursive: true, force: true })
        }
    })
})
