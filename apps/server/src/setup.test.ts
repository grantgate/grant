// SPDX-License-Identifier: Apache-2.0
// First-run setup over HTTP (.plan/12 §3.1, D-12.24): the real SQLite store and setup tokens, with Better Auth
// replaced by a fake whose session is whatever the `session` cookie names. Better Auth itself is tested in
// @grantgate/auth.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Auth, AuthSession } from '@grantgate/auth'
import { createAuth, createSetupTokens } from '@grantgate/auth'
import { startSetup, uuidv7Generator } from '@grantgate/core'
import { openSqlite, type Store } from '@grantgate/db'
import { untold } from '@grantgate/words/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createDescribedApp as createApp } from './openapi.fixtures.ts'
import { rateLimit } from './rate-limit.ts'

const BASE = 'https://grant.test'
const clock = { now: () => new Date('2026-12-09T10:00:00Z') }

interface FakeUser {
    id: string
    passkeys: number
    signedOut?: boolean
}

function fakeAuth(users: Map<string, FakeUser>, organizations: () => Promise<unknown[]>) {
    const handled: Array<{ path: string; clientIp: string | null }> = []
    const userOf = (headers: Headers) => {
        const id = /(?:^|; )__Host-grant_session=([^;]+)/.exec(headers.get('cookie') ?? '')?.[1]
        const user = id ? users.get(id) : undefined

        return user && !user.signedOut ? user : undefined
    }
    const activated: string[] = []
    const control = { failActivation: false, endAfterSessionRead: false }
    /** Signs the user out in another tab, right after the request read the session. */
    const endIfAsked = (headers: Headers) => {
        const user = userOf(headers)

        if (user && control.endAfterSessionRead) {
            user.signedOut = true
        }
    }
    const auth: Auth = {
        async handler(request, clientIp) {
            handled.push({ path: new URL(request.url).pathname, clientIp })
            return new Response('auth')
        },
        async getSession(headers) {
            const user = userOf(headers)
            const session: AuthSession | null = user
                ? {
                      user: {
                          id: user.id,
                          email: `${user.id}@acme.test`,
                          name: 'Owner',
                          emailVerified: true,
                          isInstanceAdmin: false
                      },
                      session: {
                          id: 'session-1',
                          createdAt: clock.now(),
                          expiresAt: clock.now(),
                          activeOrganizationId: null,
                          passkeyAt: null
                      }
                  }
                : null

            const sent = new Headers({ 'x-session-refreshed': '1' })

            // Better Auth ends a session with one removal per cookie it set.
            if (!user) {
                sent.append('set-cookie', 'grant_session=; Max-Age=0; Path=/')
                sent.append('set-cookie', 'grant.dont_remember=; Max-Age=0; Path=/')
            }

            return { session, headers: sent }
        },
        peekSession: async () => null,
        organizations: async (headers) => {
            endIfAsked(headers)
            return userOf(headers) ? (organizations() as never) : null
        },
        stepUpLacks: async () => 'confirmation',
        passkeyCount: async (headers) => {
            const user = userOf(headers)

            endIfAsked(headers)
            return userOf(headers) ? (user as FakeUser).passkeys : null
        },
        memberRole: async () => 'owner',
        invitations: {} as Auth['invitations'],
        members: async () => [],
        async setActiveOrganization(headers, organizationId) {
            if (control.failActivation) {
                throw new Error('database unavailable')
            }

            activated.push(organizationId)
            return userOf(headers) ? new Headers() : null
        }
    }

    return { auth, handled, activated, control }
}

describe('setup over HTTP', () => {
    let dir: string
    let store: Store
    let token: string
    let users: Map<string, FakeUser>
    let handled: Array<{ path: string; clientIp: string | null }>
    let activated: string[]
    let control: { failActivation: boolean; endAfterSessionRead: boolean }
    let activationFailures: unknown[]
    let completed: Array<{ userId: string; organizationId: string }>
    let app: ReturnType<typeof createApp>
    const ids = uuidv7Generator(clock)

    async function user(passkeys = 1) {
        const id = ids.next()
        // biome-ignore lint/suspicious/noExplicitAny: the auth tables are typed per dialect.
        const db = store.authDatabase.db as any

        await db.insert(store.authDatabase.schema.auth_user).values({
            id,
            name: 'Owner',
            email: `${id}@acme.test`,
            emailVerified: true,
            createdAt: clock.now(),
            updatedAt: clock.now()
        })
        users.set(id, { id, passkeys })
        return id
    }

    beforeEach(async () => {
        dir = mkdtempSync(join(tmpdir(), 'grant-setup-'))
        store = openSqlite(join(dir, 'grant.db'))
        users = new Map()
        completed = []

        const setup = { setup: store, tokens: createSetupTokens(), clock, ids }
        const started = await startSetup(setup)

        token = started.state === 'pending' ? started.token : ''

        const fake = fakeAuth(users, async () => {
            // biome-ignore lint/suspicious/noExplicitAny: the auth tables are typed per dialect.
            const db = store.authDatabase.db as any
            // biome-ignore lint/suspicious/noExplicitAny: as above.
            const table = store.authDatabase.schema.auth_organization as any

            // What the real adapter answers with: no other column.
            return db.select({ id: table.id, name: table.name, slug: table.slug }).from(table)
        })

        handled = fake.handled
        activated = fake.activated
        control = fake.control
        activationFailures = []
        app = createApp({
            version: '0.0.0-test',
            baseUrl: BASE,
            identity: {
                auth: fake.auth,
                setup,
                providers: [{ id: 'oidc', name: 'Acme SSO' }],
                passkey: true,
                clientIp: () => '198.51.100.7',
                setupLimit: rateLimit({ max: 100, windowMs: 60_000, clock }),
                onSetupCompleted: (event) => completed.push(event),
                onActivationFailed: (error) => activationFailures.push(error)
            }
        })
    })

    afterEach(async () => {
        await store.close()
        rmSync(dir, { recursive: true, force: true })
    })

    const bearer = (value: string) => ({ authorization: `Bearer ${value}` })
    const finish = (
        userId: string | undefined,
        organization: unknown = { name: 'Acme', slug: 'acme' },
        headers: Record<string, string> = {}
    ) =>
        app.request(`${BASE}/api/v1/setup`, {
            method: 'POST',
            headers: {
                ...bearer(token),
                'content-type': 'application/json',
                origin: BASE,
                ...(userId && { cookie: `__Host-grant_session=${userId}` }),
                ...headers
            },
            body: JSON.stringify({ organization })
        })

    it('tells the dashboard that setup is needed and how people sign in', async () => {
        const response = await app.request(`${BASE}/api/v1/meta`)

        expect(await response.json()).toMatchObject({
            setupRequired: true,
            auth: { providers: [{ id: 'oidc', name: 'Acme SSO' }], passkey: true }
        })
    })

    it('checks the token before sign-in, answering the same for a wrong and a missing one', async () => {
        const ok = await app.request(`${BASE}/api/v1/setup`, { headers: bearer(token) })

        expect(ok.status).toBe(200)
        expect(await ok.json()).toEqual({ expiresAt: '2026-12-10T10:00:00.000Z' })

        // Another last character, whatever the random token ends with.
        const wrong = `${token.slice(0, -1)}${token.endsWith('x') ? 'y' : 'x'}`

        for (const headers of [bearer(wrong), bearer('grant_setup_nope'), {}]) {
            const refused = await app.request(`${BASE}/api/v1/setup`, { headers })

            expect(refused.status).toBe(401)
            expect(refused.headers.get('www-authenticate')).toBe('Bearer')
            const body = await refused.json()
            expect(body).toMatchObject({
                code: 'setup.invalid_token',
                words: {
                    id: `setup.invalid_token.${'authorization' in headers ? 'expired' : 'missing'}`
                }
            })
            expect(untold(body as Parameters<typeof untold>[0])).toEqual([])
        }
    })

    it('makes the signed-in user the first owner, once', async () => {
        const owner = await user()
        const response = await finish(owner, { name: 'Acme', slug: 'acme' })

        expect(response.status).toBe(201)
        expect(response.headers.get('x-session-refreshed')).toBe('1')
        const { organization } = (await response.json()) as { organization: { id: string } }
        expect(completed).toEqual([
            { userId: owner, organizationId: organization.id, ip: '198.51.100.7', userAgent: null }
        ])
        // The new organization is the session's active one, set by the server.
        expect(activated).toEqual([organization.id])

        const me = await app.request(`${BASE}/api/v1/me`, {
            headers: { cookie: `__Host-grant_session=${owner}` }
        })
        expect(await me.json()).toMatchObject({
            user: { id: owner },
            organizations: [{ id: organization.id, name: 'Acme', slug: 'acme' }]
        })
        expect(await (await app.request(`${BASE}/api/v1/meta`)).json()).toMatchObject({
            setupRequired: false
        })

        // Used up: the same token, by anyone, is told setup is done.
        const again = await finish(await user())
        expect(again.status).toBe(404)
        expect(await again.json()).toMatchObject({ code: 'setup.completed' })
        expect((await app.request(`${BASE}/api/v1/setup`, { headers: bearer(token) })).status).toBe(404)
    })

    it('makes nothing for a page that was opened for someone else', async () => {
        const [shown, now] = [await user(), await user()]
        const rows = async (table: 'auth_organization' | 'auth_member') => {
            // biome-ignore lint/suspicious/noExplicitAny: the auth tables are typed per dialect.
            const db = store.authDatabase.db as any
            // biome-ignore lint/suspicious/noExplicitAny: as above.
            return db.select().from(store.authDatabase.schema[table] as any)
        }
        const admins = async () => {
            // biome-ignore lint/suspicious/noExplicitAny: the auth tables are typed per dialect.
            const db = store.authDatabase.db as any
            // biome-ignore lint/suspicious/noExplicitAny: as above.
            const found = await db.select().from(store.authDatabase.schema.auth_user as any)

            return (found as Array<{ isInstanceAdmin: unknown }>).filter((each) => each.isInstanceAdmin)
        }

        const refused = await finish(now, undefined, { 'x-grant-viewer': shown })

        expect(refused.status).toBe(409)
        expect(await refused.json()).toMatchObject({ code: 'auth.session_changed' })
        expect(await rows('auth_organization')).toEqual([])
        expect(await rows('auth_member')).toEqual([])
        expect(await admins()).toEqual([])
        expect(completed).toEqual([])
        expect(activated).toEqual([])

        // For the person who is signed in, it goes on, with the same token.
        expect((await finish(now, undefined, { 'x-grant-viewer': now })).status).toBe(201)
        expect(await admins()).toHaveLength(1)
    })

    it('asks whoever is not signed in to sign in, but only with a valid token', async () => {
        const signIn = await finish(undefined)

        expect(signIn.status).toBe(401)
        expect(await signIn.json()).toMatchObject({
            code: 'auth.unauthenticated',
            words: { id: 'auth.unauthenticated.setup' }
        })

        const wrong = await finish(undefined, undefined, bearer('grant_setup_nope'))
        expect(await wrong.json()).toMatchObject({ code: 'setup.invalid_token' })
    })

    it('asks for a passkey before it finishes', async () => {
        const owner = await user(0)
        const response = await finish(owner)

        expect(response.status).toBe(409)
        expect(await response.json()).toMatchObject({ code: 'setup.passkey_required' })
        expect(completed).toEqual([])
    })

    it('refuses a body of the wrong shape and an organization it cannot use', async () => {
        const owner = await user()
        const shape = await finish(owner, 'Acme')

        expect(shape.status).toBe(422)
        expect(await shape.json()).toMatchObject({
            code: 'validation.failed',
            words: { id: 'validation.failed.setup_body' },
            errors: [{ pointer: '/organization' }]
        })
        const huge = await finish(owner, { name: 'a'.repeat(9_000), slug: 'acme' })
        expect(await huge.json()).toMatchObject({ words: { id: 'request.too_large.setup' } })

        const slug = await finish(owner, { name: 'Acme', slug: 'Acme Inc' })
        expect(slug.status).toBe(422)
        expect(await slug.json()).toMatchObject({
            code: 'setup.invalid_organization',
            words: { id: 'setup.invalid_organization.slug', params: { max: 48 } },
            details: { issues: [{ field: 'slug' }] }
        })
    })

    it('refuses a signed-in request from another site', async () => {
        const response = await finish(await user(), undefined, { origin: 'https://evil.test' })

        expect(response.status).toBe(403)
        expect(await response.json()).toMatchObject({ code: 'auth.forbidden' })
        expect(completed).toEqual([])
    })

    it('limits setup requests per address', async () => {
        const limited = createApp({
            version: '0.0.0-test',
            baseUrl: BASE,
            identity: {
                auth: fakeAuth(users, async () => []).auth,
                setup: { setup: store, tokens: createSetupTokens(), clock, ids },
                providers: [],
                passkey: false,
                clientIp: () => '198.51.100.7'
            }
        })
        const answers: Response[] = []

        for (let attempt = 0; attempt < 6; attempt += 1) {
            answers.push(await limited.request(`${BASE}/api/v1/setup`, { headers: bearer('wrong') }))
        }

        expect(answers.map(({ status }) => status)).toEqual([401, 401, 401, 401, 401, 429])
        expect(await answers[5]?.json()).toMatchObject({ words: { id: 'rate_limited.wait_minute' } })
    })

    it('says who is not signed in, and hands /api/auth to Better Auth with the client address', async () => {
        const me = await app.request(`${BASE}/api/v1/me`)

        expect(me.status).toBe(401)
        expect(await me.json()).toMatchObject({ code: 'auth.unauthenticated' })
        expect(me.headers.getSetCookie()).toEqual([
            'grant_session=; Max-Age=0; Path=/',
            'grant.dont_remember=; Max-Age=0; Path=/'
        ])
        expect(me.headers.get('x-session-refreshed')).toBe('1')

        const response = await app.request(`${BASE}/api/auth/get-session`)
        expect(await response.text()).toBe('auth')
        expect(handled).toEqual([{ path: '/api/auth/get-session', clientIp: '198.51.100.7' }])
    })

    it('serves Better Auth itself under /api/auth, with Grant routes beside it', async () => {
        const real = createApp({
            version: '0.0.0-test',
            baseUrl: BASE,
            identity: {
                auth: createAuth({
                    database: store.authDatabase,
                    baseURL: BASE,
                    secret: 'test-secret-that-is-long-enough-for-better-auth',
                    log: () => {}
                }),
                setup: { setup: store, tokens: createSetupTokens(), clock, ids },
                providers: [],
                passkey: true
            }
        })

        const session = await real.request(`${BASE}/api/auth/get-session`)
        expect(session.status).toBe(200)
        expect(await session.json()).toBeNull()
        expect((await real.request(`${BASE}/api/v1/me`)).status).toBe(401)

        // Better Auth refuses a cross-site sign-out on its own, as Grant does on its routes.
        const crossSite = await real.request(`${BASE}/api/auth/sign-out`, {
            method: 'POST',
            headers: {
                origin: 'https://evil.test',
                cookie: 'grant_session=x',
                'content-type': 'application/json'
            },
            body: '{}'
        })
        expect(crossSite.status).toBe(403)
    })

    it('checks the token before reading the body, signed in or not', async () => {
        const owner = await user()
        const response = await app.request(`${BASE}/api/v1/setup`, {
            method: 'POST',
            headers: {
                ...bearer('grant_setup_nope'),
                origin: BASE,
                cookie: `__Host-grant_session=${owner}`,
                'content-type': 'application/json'
            },
            body: 'not json'
        })

        expect(response.status).toBe(401)
        expect(await response.json()).toMatchObject({ code: 'setup.invalid_token' })
    })

    it('finishes setup even when the organization cannot be made active', async () => {
        control.failActivation = true
        const response = await finish(await user())

        expect(response.status).toBe(201)
        expect(activationFailures).toEqual([{ errorName: 'Error' }])
        expect(await (await app.request(`${BASE}/api/v1/meta`)).json()).toMatchObject({
            setupRequired: false
        })
    })

    it('asks to sign in when the session ends during the request, rather than failing', async () => {
        control.endAfterSessionRead = true
        const response = await finish(await user())

        expect(response.status).toBe(401)
        expect(await response.json()).toMatchObject({ code: 'auth.unauthenticated' })
        expect(completed).toEqual([])

        const me = await app.request(`${BASE}/api/v1/me`, {
            headers: { cookie: `__Host-grant_session=${await user()}` }
        })
        expect(me.status).toBe(401)
        expect(await me.json()).toMatchObject({ code: 'auth.unauthenticated' })
    })

    it('guards only requests that carry the session cookie', async () => {
        // A load balancer's affinity cookie, no Origin: a script, not a signed-in browser.
        const response = await app.request(`${BASE}/api/v1/setup`, {
            method: 'POST',
            headers: { ...bearer(token), cookie: 'lb_affinity=abc', 'content-type': 'application/json' },
            body: JSON.stringify({ organization: { name: 'Acme', slug: 'acme' } })
        })

        expect(response.status).toBe(401)
        expect(await response.json()).toMatchObject({ code: 'auth.unauthenticated' })
    })
})
