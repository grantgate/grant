// SPDX-License-Identifier: Apache-2.0
// Failures and refusals under /api/auth/, on the real app with the real sign-in library over SQLite and a
// fake identity provider: what each one answers, and that nothing of a driver error is logged or returned.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type AuthConfig, createAuth, createSetupTokens, type OidcProvider } from '@grantgate/auth'
import { startSetup, uuidv7Generator } from '@grantgate/core'
import { openSqlite } from '@grantgate/db'
import { pino } from 'pino'
import { afterAll, beforeAll, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'
import { Browser } from '../../../packages/auth/src/browser.fixtures.ts'
import { createFakeIdp, type FakeIdp } from '../../../packages/auth/src/fake-idp.fixtures.ts'
import { betterAuthLog } from './auth-log.ts'
import { createInvitationTokens } from './invitation-token.ts'
import { createDescribedApp as createApp } from './openapi.fixtures.ts'

const BASE = 'https://grant.test'
const AUTH = `${BASE}/api/auth`
const REQUEST_ID = '01900000-0000-7000-8000-00000000000e'
const SECRET = 'bound-secret'
const DOWN = 'https://down.test'
const BAD = 'https://bad.test'
const UNHANDLED = 'a request failed without being handled'
const clock = { now: () => new Date() }
const ids = uuidv7Generator(clock)
class SqliteError extends Error {}

let database: Awaited<ReturnType<typeof openDatabase>>
let idp: FakeIdp
let app: ReturnType<typeof createApp>
let lines: Array<Record<string, unknown>>
let output: string[]
let consoles: MockInstance[]
let activationFailures: unknown[]
/** Statements matching `sql` fail in the driver, with an error that quotes what was bound. */
let failing: { sql: RegExp; code: string } | undefined
let bound: string[]
/** What the token endpoint answers instead of the fake provider, when a test sets it. */
let tokenAnswer: Response | undefined

const log = pino(
    { base: null, timestamp: false },
    {
        write: (line: string) => {
            output.push(line)
            lines.push(JSON.parse(line))
        }
    }
)

const provider = (changes: Partial<OidcProvider> = {}) => [
    {
        id: 'oidc',
        discoveryUrl: idp.discoveryUrl,
        clientId: idp.clientId,
        clientSecret: idp.clientSecret,
        ...changes
    }
]

/** A new database, whose driver fails where `failing` says, and the token that sets it up. */
async function openDatabase() {
    const dir = mkdtempSync(join(tmpdir(), 'grant-auth-errors-'))
    const store = openSqlite(join(dir, 'grant.db'))
    // biome-ignore lint/suspicious/noExplicitAny: Store exposes the dialect-specific auth database as unknown.
    const sqlite = (store.authDatabase.db as any).$client
    const prepare = sqlite.prepare.bind(sqlite)
    sqlite.prepare = (sql: string) => {
        const broken = failing
        if (!broken?.sql.test(sql)) return prepare(sql)
        const fail = (...params: unknown[]) => {
            bound.push(
                ...params.filter((value) => typeof value === 'string' && value.length >= 8).map(String)
            )
            const cause = new Error(`${SECRET} in the cause: ${params}`)
            throw Object.assign(new SqliteError(`${SECRET}: ${params}`, { cause }), {
                code: broken.code,
                params
            })
        }
        return { run: fail, all: fail, get: fail, raw: () => ({ all: fail, get: fail }), safeIntegers() {} }
    }
    const started = await startSetup({ setup: store, tokens: createSetupTokens(), clock })

    return {
        store,
        sqlite,
        setupToken: started.state === 'pending' ? started.token : '',
        async close() {
            await store.close()
            rmSync(dir, { recursive: true, force: true })
        }
    }
}

function appWith(config: Partial<AuthConfig> = {}, clientIp = '198.51.100.7', { store } = database) {
    const auth = createAuth({
        database: store.authDatabase,
        baseURL: BASE,
        secret: 'test-secret-that-is-long-enough-for-better-auth',
        oidc: provider(),
        canCreateOrganization: () => true,
        rateLimit: false,
        log: betterAuthLog(log),
        ...config
    })

    return createApp({
        version: 'test',
        baseUrl: BASE,
        log,
        requestIds: { next: () => REQUEST_ID },
        identity: {
            auth,
            setup: { setup: store, tokens: createSetupTokens(), clock, ids },
            providers: [],
            passkey: true,
            clientIp: () => clientIp,
            onActivationFailed: (error) => activationFailures.push(error),
            projects: { store: store as never, clock, ids },
            invitations: { tokens: createInvitationTokens([Buffer.alloc(32, 7).toString('base64')]), clock }
        }
    })
}

beforeAll(async () => {
    idp = await createFakeIdp()
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init)
        if (request.url.startsWith(DOWN)) throw new TypeError(`${SECRET}: connection refused`)
        if (request.url.startsWith(BAD)) {
            return Response.json({
                issuer: BAD,
                jwks_uri: `http://[${SECRET}`,
                authorization_endpoint: `${BAD}/authorize`,
                token_endpoint: `${BAD}/token`
            })
        }
        if (tokenAnswer && request.url === `${idp.issuer}/token`) return tokenAnswer.clone()
        return idp.handle(request)
    })
    database = await openDatabase()
    app = appWith()
})

afterAll(async () => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    await database.close()
})

beforeEach(() => {
    lines = []
    output = []
    bound = []
    failing = undefined
    activationFailures = []
    tokenAnswer = undefined
    vi.restoreAllMocks()
    consoles = (['error', 'warn', 'log', 'info', 'debug'] as const).map((name) =>
        vi.spyOn(console, name).mockImplementation(() => {})
    )
})

const browser = (target = () => app) =>
    new Browser({ [BASE]: async (request) => target().fetch(request), [idp.issuer]: idp.handle }, BASE)

const json = (body: unknown): RequestInit => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
})

let people = 0

/** Starts a sign-in and returns where the provider sends the browser back to. */
async function toCallback(b: Browser, emailVerified = true) {
    people += 1
    idp.login({
        sub: `person-${people}`,
        email: `p${people}@acme.test`,
        email_verified: emailVerified,
        name: 'P'
    })
    const started = await b.fetch(
        `${AUTH}/sign-in/social`,
        json({ provider: 'oidc', callbackURL: '/projects', errorCallbackURL: '/login' })
    )
    const { url } = (await started.json()) as { url: string }

    return (await idp.handle(new Request(url))).headers.get('location') as string
}

async function signedIn(target = () => app) {
    const b = browser(target)
    await b.fetch(await toCallback(b))
    lines = []
    return b
}

const fail = (sql: RegExp, code = 'SQLITE_IOERR') => {
    failing = { sql, code }
}

const finishSetup = (b: Browser, token = database.setupToken) =>
    b.fetch(`${BASE}/api/v1/setup`, {
        ...json({ organization: { name: 'Acme', slug: 'acme' } }),
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
    })

const expectQuietConsole = () => {
    for (const spy of consoles) {
        expect(spy).not.toHaveBeenCalled()
    }
}

/** Nothing of the failure's message, cause or bound values, in the answer, the log or the console. */
function expectNothingRaw(text: string) {
    const seen = `${text}\n${output.join('')}`
    expect(bound.length).toBeGreaterThan(0)
    for (const value of [SECRET, 'Failed query', ...bound]) {
        expect(seen).not.toContain(value)
    }
    expectQuietConsole()
}

const entry = (fields: object, msg: string) => ({ level: 50, ...fields, msg })
const driver = (code = 'SQLITE_IOERR') => ({ errorName: 'DrizzleQueryError', causeName: 'SqliteError', code })
/** The wrapper Better Auth's session lookup puts around a driver error. */
const wrapped = { errorName: 'APIError', causeName: 'DrizzleQueryError', code: 'SQLITE_IOERR' }
const unhandled = (route: string, fields: object = driver(), method = 'GET') =>
    entry({ requestId: REQUEST_ID, method, route, ...fields }, UNHANDLED)

async function expectProblem(response: Response) {
    const text = await response.text()
    expect(response.status).toBe(500)
    expect(response.headers.get('content-type')).toBe('application/problem+json')
    expect(response.headers.get('x-request-id')).toBe(REQUEST_ID)
    expect(JSON.parse(text)).toMatchObject({ code: 'internal', requestId: REQUEST_ID })
    expectNothingRaw(text)
}

describe('an unexpected failure under /api/auth/', () => {
    it('answers the problem when a sign-in cannot be started', async () => {
        fail(/insert into "auth_verification"/)

        const response = await browser().fetch(
            `${AUTH}/sign-in/social`,
            json({ provider: 'oidc', callbackURL: '/projects' })
        )

        await expectProblem(response)
        expect(lines).toEqual([unhandled('/api/auth/*', driver(), 'POST')])
    })

    it('answers the problem when the callback cannot create the session', async () => {
        const b = browser()
        const callback = await toCallback(b)
        fail(/insert into "auth_session"/)

        await expectProblem(await b.fetch(callback))
        expect(lines).toEqual([unhandled('/api/auth/*')])
    })

    it.each([
        ['listing passkeys', /"auth_passkey"/, '/passkey/list-user-passkeys'],
        ['listing organizations', /"auth_member"/, '/organization/list']
    ])('answers the problem for an endpoint: %s', async (_, sql, path) => {
        const b = await signedIn()
        fail(sql)

        await expectProblem(await b.fetch(`${AUTH}${path}`))
        expect(lines).toEqual([unhandled('/api/auth/*')])
    })

    it('answers the problem when an invitation cannot be saved', async () => {
        const b = await signedIn()
        await b.fetch(`${AUTH}/organization/create`, json({ name: 'Acme', slug: 'invites' }))
        fail(/insert into "auth_invitation"/)

        await expectProblem(
            await b.fetch(
                `${BASE}/api/v1/org/invitations`,
                json({ email: 'invitee@acme.test', role: 'member' })
            )
        )
        expect(bound).toContain('invitee@acme.test')
        expect(lines).toEqual([unhandled('/api/v1/org/invitations', driver(), 'POST')])
    })

    it('answers the problem when the session age cannot be checked', async () => {
        const b = await signedIn()
        fail(/from "auth_session"/)

        await expectProblem(await b.fetch(`${AUTH}/get-session`))
        expect(lines).toEqual([
            entry(driver(), 'INTERNAL_SERVER_ERROR'),
            entry(wrapped, 'Could not check the session age, so the request was refused'),
            unhandled('/api/auth/*', wrapped)
        ])
    })

    it.each([
        [
            'reading the state',
            /from "auth_verification"/,
            '/api/auth/error?error=internal_server_error',
            ['Failed to parse state']
        ],
        [
            'looking up the account',
            /from "auth_account"/,
            '/api/auth/error?error=internal_server_error',
            ['Better auth was unable to query your database.\nError: ']
        ],
        [
            'creating the user',
            /insert into "auth_user"/,
            '/login?error=unable_to_create_user',
            ['Unable to create OAuth user', 'unable_to_create_user']
        ]
    ])('keeps the redirect the callback answers itself: %s', async (_, sql, location, messages) => {
        const b = browser()
        const callback = await toCallback(b)
        fail(sql, 'ECONNREFUSED')

        const response = await b.fetch(callback)

        expect(response.status).toBe(302)
        expect(new URL(response.headers.get('location') as string, BASE).href).toBe(`${BASE}${location}`)
        expectNothingRaw(JSON.stringify([...response.headers]))
        expect(lines).toEqual(
            messages.map((message) =>
                entry(message.startsWith('unable_') ? {} : driver('ECONNREFUSED'), message)
            )
        )
    })
})

describe("a failure in a route that asks the sign-in library itself (Grant's own)", () => {
    const listed = [entry(driver(), 'INTERNAL_SERVER_ERROR')]

    it.each([
        ['the signed-in person', /from "auth_session"/, '/api/v1/me', listed, wrapped],
        ["a person's organizations", /"auth_member"/, '/api/v1/projects', [], driver()]
    ])('answers the problem: %s', async (_, sql, path, before, fields) => {
        const b = await signedIn()
        fail(sql)

        await expectProblem(await b.fetch(`${BASE}${path}`))
        expect(lines).toEqual([...before, unhandled(path, fields)])
    })

    it('answers the problem when setup cannot count the passkeys', async () => {
        const b = await signedIn()
        fail(/"auth_passkey"/)

        await expectProblem(await finishSetup(b))
        expect(lines).toEqual([unhandled('/api/v1/setup', driver(), 'POST')])
    })
})

describe('what sign-in answers on purpose', () => {
    const answer = async (response: Response) => [
        response.status,
        response.headers.get('location'),
        await response.text()
    ]
    const post = (path: string, body: string, headers: Record<string, string> = {}) =>
        app.request(`${AUTH}${path}`, {
            method: 'POST',
            headers: { origin: BASE, 'content-type': 'application/json', ...headers },
            body
        })

    it.each([
        [
            'a request from another origin',
            () => post('/sign-out', '{}', { origin: 'https://evil.test', cookie: 'a=b' }),
            403,
            '{"message":"Invalid origin","code":"INVALID_ORIGIN"}'
        ],
        [
            'an id that is not one',
            () => post('/organization/set-active', '{"organizationId":"nope"}'),
            400,
            '{"code":"INVALID_ID","message":"`organizationId` is not a valid id. Reload the page and try again.","words":{"id":"auth.invalid_id","params":{"key":"organizationId"}}}'
        ],
        [
            'a body that is not JSON',
            () => post('/sign-in/social', `{${SECRET}`),
            400,
            '{"message":"Invalid JSON in request body","code":"BAD_REQUEST"}'
        ],
        [
            'a body of another type',
            () => post('/sign-out', 'x', { 'content-type': 'text/plain' }),
            415,
            '{"message":"Content-Type \\"text/plain\\" is not allowed. Allowed types: application/json","code":"UNSUPPORTED_MEDIA_TYPE"}'
        ],
        [
            'nobody signed in',
            () => app.request(`${AUTH}/organization/list`),
            401,
            '{"message":"Unauthorized","code":"UNAUTHORIZED"}'
        ],
        [
            'a passkey answer with no challenge',
            () => post('/passkey/verify-authentication', '{"response":{}}'),
            400,
            '{"message":"Challenge not found","code":"CHALLENGE_NOT_FOUND"}'
        ],
        ['a path that does not exist', () => app.request(`${AUTH}/nope`), 404, '']
    ])('keeps the status and body: %s', async (_, send, status, body) => {
        expect(await answer(await send())).toEqual([status, null, body])
    })

    it('keeps the redirects and their cookies, the OAuth error redirect included', async () => {
        const b = browser()
        expect(await answer(await b.fetch(await toCallback(b)))).toEqual([302, '/projects', ''])
        expect(b.cookie(BASE, '__Host-grant_session')?.value).toBeTruthy()
        expect(b.setCookieHeaders.some((cookie) => cookie.startsWith('grant.state=;'))).toBe(true)

        const refused = browser()
        const [status, location] = await answer(await refused.fetch(await toCallback(refused, false)))
        expect(status).toBe(302)
        expect(location).toMatch(/^\/login\?error=AUTH_EMAIL_UNVERIFIED&error_description=Your\+identity/)

        expect(await answer(await app.request(`${AUTH}/callback/oidc?code=x`))).toEqual([
            302,
            `${AUTH}/error?error=state_not_found`,
            ''
        ])
    })

    it('keeps the rate limit', async () => {
        const limited = appWith({ rateLimit: undefined }, '203.0.113.9')
        const start = () =>
            limited.request(`${AUTH}/sign-in/social`, {
                ...json({ provider: 'oidc', callbackURL: '/projects' }),
                headers: { origin: BASE, 'content-type': 'application/json' }
            })

        for (let attempt = 0; attempt < 3; attempt += 1) {
            expect((await start()).status).toBe(200)
        }
        const response = await start()

        expect(response.headers.get('x-retry-after')).toBeTruthy()
        expect(await answer(response)).toEqual([
            429,
            null,
            '{"message":"Too many requests. Please try again later."}'
        ])
    })

    it('writes a refusal as a fixed text, and nothing to the console', async () => {
        await post('/sign-out', '{}', { origin: `https://${SECRET}.test`, cookie: 'a=b' })
        await post('/organization/set-active', '{"organizationId":"nope"}')

        const text = `Invalid origin: requests must come from ${BASE}, the origin of GRANT_BASE_URL`
        expect(lines).toEqual([entry({}, text)])
        expectQuietConsole()
    })
})

describe('what an operator still sees', () => {
    it.each([
        ['cannot be reached', () => `${DOWN}/discovery`, 'Discovery fetch failed for "oidc"'],
        ['has a jwks_uri that is no URL', () => `${BAD}/discovery`, 'Provider "oidc": invalid jwks_uri']
    ])('names a provider that %s', async (_, discoveryUrl, message) => {
        const target = appWith({ oidc: provider({ discoveryUrl: discoveryUrl() }) })

        await target.request(`${AUTH}/get-session`)

        expect(lines).toContainEqual(entry({}, message))
        expect(output.join('')).not.toContain(SECRET)
    })

    const refused = 'Failed to validate authorization code (provider "oidc"'

    it('says which provider refused a wrong client secret, and how', async () => {
        const target = appWith({ oidc: provider({ clientSecret: 'wrong' }) })
        const b = browser(() => target)

        const response = await b.fetch(await toCallback(b))

        expect(response.headers.get('location')).toBe('/login?error=invalid_code')
        expect(lines).toEqual([entry({}, `${refused}, HTTP 401, invalid_client)`)])
    })

    it("repeats nothing else of the token endpoint's answer", async () => {
        const b = browser()
        const callback = await toCallback(b)
        const answer = { error: SECRET, error_description: SECRET, error_uri: `https://${SECRET}.test` }
        tokenAnswer = Response.json(answer, { status: 400, statusText: SECRET })

        const response = await b.fetch(callback)

        expect(response.headers.get('location')).toBe('/login?error=invalid_code')
        expect(lines).toEqual([entry({}, `${refused}, HTTP 400)`)])
        expect(output.join('')).not.toContain(SECRET)
        expectQuietConsole()
    })

    it('gives the caller safe fields when setup cannot make its organization active', async () => {
        // Its own database: finishing setup would refuse the other setup test, whichever ran first.
        const own = await openDatabase()
        const target = appWith({}, undefined, own)
        const b = await signedIn(() => target)
        const user = own.sqlite.prepare('SELECT user_id FROM auth_session').get()
        own.sqlite
            .prepare(
                "INSERT INTO auth_passkey (id, public_key, user_id, credential_id, counter, device_type, backed_up) VALUES (?, 'k', ?, 'c', 0, 'singleDevice', 0)"
            )
            .run(ids.next(), user.user_id)
        fail(/update "auth_session"/)

        const response = await finishSetup(b, own.setupToken)
        expect(response.status).toBe(201)
        expect(activationFailures).toEqual([driver()])
        // The answer names the new organization, which was also bound to the failed statement.
        expectNothingRaw(JSON.stringify([...response.headers]))
        await own.close()
    })
})
