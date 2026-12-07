// SPDX-License-Identifier: Apache-2.0
// Better Auth as Grant wires it, end to end through HTTP: OIDC sign-in against a fake provider, passkey
// registration and sign-in with a software authenticator, organizations and teams. SQLite always;
// Postgres when GRANT_TEST_PG_URL is set.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openPg, openSqlite, type Store } from '@grantgate/db'
import { Client } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAuthenticator, type SoftwareAuthenticator } from './authenticator.fixtures.ts'
import { type Auth, CLIENT_IP_HEADER, createAuth, isFresh } from './better-auth.ts'
import { Browser } from './browser.fixtures.ts'
import { createFakeIdp, type FakeIdp, type IdpUser } from './fake-idp.fixtures.ts'

const APP = 'https://grant.test'
const SECRET = 'test-secret-that-is-long-enough-for-better-auth'
type RegisterOptions = Parameters<SoftwareAuthenticator['register']>[0] & { authenticatorSelection?: unknown }
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

interface Database {
    open(): Promise<Store>
    dispose(): Promise<void>
}

function sqlite(): Database {
    const dir = mkdtempSync(join(tmpdir(), 'grant-auth-'))
    return {
        open: async () => openSqlite(join(dir, 'grant.db')),
        dispose: async () => rmSync(dir, { recursive: true, force: true })
    }
}

function postgres(adminUrl: string): Database {
    const name = `grant_auth_${process.pid}_${Date.now()}`
    const url = new URL(adminUrl)
    url.pathname = `/${name}`
    const admin = async (sql: string) => {
        const client = new Client({ connectionString: adminUrl })
        await client.connect()
        await client.query(sql)
        await client.end()
    }
    return {
        async open() {
            await admin(`CREATE DATABASE ${name}`)
            return openPg(url.href)
        },
        dispose: () => admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
    }
}

const databases: [string, () => Database][] = [['sqlite', sqlite]]
const pgUrl = process.env.GRANT_TEST_PG_URL
if (pgUrl) {
    databases.push(['postgres', () => postgres(pgUrl)])
}

let sequence = 0
const person = (overrides: Partial<IdpUser> = {}): IdpUser => {
    sequence += 1
    return {
        sub: `user-${sequence}`,
        email: `user${sequence}@acme.test`,
        email_verified: true,
        name: `User ${sequence}`,
        ...overrides
    }
}

describe.each(databases)('Better Auth on %s', (name, make) => {
    let database: Database
    let store: Store
    let idp: FakeIdp
    let other: FakeIdp
    let auth: Auth
    let allowOrganizations = true

    const json = (body: unknown): RequestInit => ({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
    })
    const browser = () =>
        new Browser(
            {
                [APP]: (request) => auth.handler(request),
                [idp.issuer]: idp.handle,
                [other.issuer]: other.handle
            },
            APP
        )
    const cookieHeader = (b: Browser) =>
        new Headers({
            cookie: [...(b.cookies.get(APP) ?? [])].map(([name, { value }]) => `${name}=${value}`).join('; ')
        })

    async function signIn(b: Browser, user: IdpUser, providerId = 'corp') {
        ;(providerId === 'corp' ? idp : other).login(user)
        const started = await b.fetch(
            `${APP}/api/auth/sign-in/social`,
            json({ provider: providerId, callbackURL: '/projects', errorCallbackURL: '/login' })
        )
        expect(started.status).toBe(200)
        const { url } = (await started.json()) as { url: string }
        return b.navigate(url)
    }

    beforeAll(async () => {
        database = make()
        store = await database.open()
        idp = await createFakeIdp('https://idp.test')
        other = await createFakeIdp('https://other-idp.test')

        // Better Auth calls the provider from the server: discovery, JWKS, token and userinfo.
        vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
            const request = new Request(input, init)
            const target = [idp, other].find((candidate) => request.url.startsWith(candidate.issuer))
            if (!target) {
                throw new Error(`Unexpected outbound request to ${request.url}`)
            }
            return target.handle(request)
        })

        auth = createAuth({
            database: store.authDatabase,
            baseURL: APP,
            secret: SECRET,
            oidc: [
                {
                    id: 'corp',
                    discoveryUrl: idp.discoveryUrl,
                    clientId: idp.clientId,
                    clientSecret: idp.clientSecret
                },
                {
                    id: 'other',
                    discoveryUrl: other.discoveryUrl,
                    clientId: other.clientId,
                    clientSecret: other.clientSecret
                }
            ],
            canCreateOrganization: () => allowOrganizations,
            // Flows sign in many times a second from one address; the limit itself is tested below.
            rateLimit: false,
            // Several tests fail on purpose; keep their expected errors out of the output.
            log: () => {}
        })
    })

    afterAll(async () => {
        vi.unstubAllGlobals()
        await store?.close()
        await database.dispose()
    })

    beforeEach(() => {
        allowOrganizations = true
    })

    it('signs in with OIDC using PKCE, a nonce and a verified ID token', async () => {
        const b = browser()
        const user = person()

        expect(await signIn(b, user)).toEqual({ url: `${APP}/projects` })

        const [authorize] = idp.authorizeRequests.slice(-1)
        expect(authorize?.searchParams.get('code_challenge_method')).toBe('S256')
        expect(authorize?.searchParams.get('nonce')).toBeTruthy()

        const session = await auth.getSession(cookieHeader(b))
        expect(session?.user).toMatchObject({ email: user.email, name: user.name, emailVerified: true })
        expect(session?.user.id).toMatch(UUID_V7)
        expect(session?.session.id).toMatch(UUID_V7)
    })

    it('sets the session cookie of 12 §5.1', async () => {
        const b = browser()
        await signIn(b, person())

        const header = b.setCookieHeaders.find((cookie) => cookie.startsWith('__Host-grant_session='))
        expect(header).toBeDefined()
        expect(header).toMatch(/HttpOnly/i)
        expect(header).toMatch(/Secure/i)
        expect(header).toMatch(/SameSite=Lax/i)
        expect(header).toMatch(/Path=\//i)
        expect(header).not.toMatch(/Domain=/i)
        expect(b.setCookieHeaders.some((cookie) => cookie.startsWith('better-auth'))).toBe(false)
    })

    it('refuses an account whose provider has not verified the email', async () => {
        const b = browser()
        const { url } = await signIn(b, person({ email_verified: false }))

        expect(new URL(url).searchParams.get('error')).toBe('AUTH_EMAIL_UNVERIFIED')
        expect(await auth.getSession(cookieHeader(b))).toBeNull()
    })

    it('never links a second provider to an existing user by email', async () => {
        const user = person()
        const first = browser()
        await signIn(first, user)
        const owner = await auth.getSession(cookieHeader(first))

        const second = browser()
        const { url } = await signIn(second, { ...user, sub: 'someone-else' }, 'other')

        expect(new URL(url).searchParams.get('error')).toBe('account_not_linked')
        expect(await auth.getSession(cookieHeader(second))).toBeNull()
        // The original user still signs in normally.
        const again = browser()
        await signIn(again, user)
        expect((await auth.getSession(cookieHeader(again)))?.user.id).toBe(owner?.user.id)
    })

    it('registers a passkey and signs in with it, without the provider', async () => {
        const authenticator = createAuthenticator()
        const b = browser()
        await signIn(b, person())
        const owner = await auth.getSession(cookieHeader(b))

        const options = (await (
            await b.fetch(`${APP}/api/auth/passkey/generate-register-options`)
        ).json()) as RegisterOptions
        expect(options.authenticatorSelection).toMatchObject({
            residentKey: 'required',
            userVerification: 'required'
        })
        const registered = await b.fetch(
            `${APP}/api/auth/passkey/verify-registration`,
            json({ response: await authenticator.register(options, APP), name: 'Laptop' })
        )
        expect(registered.status).toBe(200)

        const fresh = browser()
        const challenge = (await (
            await fresh.fetch(`${APP}/api/auth/passkey/generate-authenticate-options`)
        ).json()) as Parameters<SoftwareAuthenticator['authenticate']>[0]
        const signedIn = await fresh.fetch(
            `${APP}/api/auth/passkey/verify-authentication`,
            json({ response: await authenticator.authenticate(challenge, APP) })
        )
        expect(signedIn.status).toBe(200)

        const session = await auth.getSession(cookieHeader(fresh))
        expect(session?.user.id).toBe(owner?.user.id)
        expect(session?.session.id).not.toBe(owner?.session.id)
    })

    it('refuses a passkey answer signed for another origin', async () => {
        const authenticator = createAuthenticator()
        const b = browser()
        await signIn(b, person())
        const options = (await (
            await b.fetch(`${APP}/api/auth/passkey/generate-register-options`)
        ).json()) as RegisterOptions

        const response = await b.fetch(
            `${APP}/api/auth/passkey/verify-registration`,
            json({ response: await authenticator.register(options, 'https://evil.test') })
        )
        expect(response.status).toBe(400)
    })

    it('creates organizations with teams for those allowed to', async () => {
        const b = browser()
        await signIn(b, person())

        const created = await b.fetch(
            `${APP}/api/auth/organization/create`,
            json({ name: 'Acme', slug: `acme-${sequence}` })
        )
        expect(created.status).toBe(200)
        const org = (await created.json()) as { id: string; members: { role: string }[] }
        expect(org.id).toMatch(UUID_V7)
        expect(org.members[0]?.role).toBe('owner')

        await b.fetch(`${APP}/api/auth/organization/set-active`, json({ organizationId: org.id }))
        expect((await auth.getSession(cookieHeader(b)))?.session.activeOrganizationId).toBe(org.id)

        const team = await b.fetch(`${APP}/api/auth/organization/create-team`, json({ name: 'Approvers' }))
        expect(team.status).toBe(200)
        const { id: teamId } = (await team.json()) as { id: string }
        const me = await auth.getSession(cookieHeader(b))
        const added = await b.fetch(
            `${APP}/api/auth/organization/add-team-member`,
            json({ teamId, userId: me?.user.id })
        )
        expect(added.status).toBe(200)

        allowOrganizations = false
        const refused = await b.fetch(
            `${APP}/api/auth/organization/create`,
            json({ name: 'Nope', slug: `nope-${sequence}` })
        )
        expect(refused.status).toBe(403)
    })

    it('refuses state-changing requests from another origin', async () => {
        const b = browser()
        await signIn(b, person())
        const response = await auth.handler(
            new Request(`${APP}/api/auth/organization/create`, {
                method: 'POST',
                headers: {
                    ...Object.fromEntries(cookieHeader(b)),
                    origin: 'https://evil.test',
                    'content-type': 'application/json'
                },
                body: JSON.stringify({ name: 'Evil', slug: `evil-${sequence}` })
            })
        )
        expect(response.status).toBe(403)
    })

    it('signs out by deleting the session', async () => {
        const b = browser()
        await signIn(b, person())
        const headers = cookieHeader(b)

        expect((await b.fetch(`${APP}/api/auth/sign-out`, json({}))).status).toBe(200)
        expect(await auth.getSession(headers)).toBeNull()
    })

    it('keeps origin checks on even under a test runner, and refuses short secrets', async () => {
        expect(process.env.VITEST).toBeTruthy()
        expect(() => createAuth({ database: store.authDatabase, baseURL: APP, secret: 'short' })).toThrow(
            /at least 32/
        )
    })

    it('rate limits /api/auth/* per client address that Grant resolved, not one the client claims', async () => {
        const limited = createAuth({
            database: store.authDatabase,
            baseURL: APP,
            secret: 'x'.repeat(40),
            rateLimit: { windowSeconds: 60, max: 3 }
        })
        const call = (headers: Record<string, string>) =>
            limited
                .handler(new Request(`${APP}/api/auth/get-session`, { headers }))
                .then((response) => response.status)
        const from = (ip: string, spoofed: string) => ({ [CLIENT_IP_HEADER]: ip, 'x-forwarded-for': spoofed })

        // The memory store outlives an auth instance, so each database run uses its own addresses.
        const net = name === 'sqlite' ? '203.0.113' : '192.0.2'
        const statuses = []
        for (let attempt = 0; attempt < 5; attempt++) {
            // A new X-Forwarded-For each time does not buy a new bucket.
            statuses.push(await call(from(`${net}.7`, `198.51.100.${attempt}`)))
        }
        expect(statuses).toEqual([200, 200, 200, 429, 429])
        expect(await call(from(`${net}.8`, '198.51.100.1'))).toBe(200)
    })

    it('ends sessions 30 days after sign-in even if they were used every day, and knows when step-up is due', async () => {
        const b = browser()
        await signIn(b, person())
        const session = await auth.getSession(cookieHeader(b))
        if (!session) {
            throw new Error('expected a session')
        }
        const started = session.session.createdAt.getTime()
        const at = (days: number) => ({ now: () => new Date(started + days * 86_400_000) })
        const later = (days: number) =>
            createAuth({
                database: store.authDatabase,
                baseURL: APP,
                secret: SECRET,
                rateLimit: false,
                clock: at(days)
            })

        expect(await later(29).getSession(cookieHeader(b))).not.toBeNull()
        expect(await later(31).getSession(cookieHeader(b))).toBeNull()

        expect(isFresh(session, new Date(started + 4 * 60_000))).toBe(true)
        expect(isFresh(session, new Date(started + 6 * 60_000))).toBe(false)
    })
})
