// SPDX-License-Identifier: Apache-2.0
// Sign-in with GitHub and with Google as Grant wires them, from the button to the callback, against fake
// providers: who gets a session, and which callbacks are refused. SQLite; what a database changes of sign-in
// is in better-auth.test.ts.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSqlite, type Store } from '@grantgate/db'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { type Auth, createAuth } from './better-auth.ts'
import { Browser } from './browser.fixtures.ts'
import { createFakeGitHubSignIn, createFakeGoogleSignIn } from './fake-social.fixtures.ts'

const APP = 'https://grant.test'
const CLIENT = '198.51.100.10'

let dir: string
let store: Store
let auth: Auth
let github: ReturnType<typeof createFakeGitHubSignIn>
let google: Awaited<ReturnType<typeof createFakeGoogleSignIn>>
/** What the server asked of a provider, by host and path. */
let asked: string[]

const PROVIDER_HOSTS = ['github.com', 'api.github.com', 'accounts.google.com', 'oauth2.googleapis.com']

const handlerOf = (host: string) => (host.endsWith('github.com') ? github.handle : google.handle)

beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'grant-social-'))
    store = openSqlite(join(dir, 'grant.db'))
    github = createFakeGitHubSignIn()
    google = await createFakeGoogleSignIn()

    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init)
        const { host, pathname } = new URL(request.url)
        if (!PROVIDER_HOSTS.includes(host)) throw new Error(`Unexpected outbound request to ${request.url}`)
        asked.push(`${host}${pathname}`)
        return handlerOf(host)(request)
    })

    auth = createAuth({
        database: store.authDatabase,
        baseURL: APP,
        secret: 'test-secret-that-is-long-enough-for-better-auth',
        github: { clientId: github.clientId, clientSecret: github.clientSecret },
        google: { clientId: google.clientId, clientSecret: google.clientSecret },
        rateLimit: false,
        // Refusals are expected here; keep their lines out of the output.
        log: () => {}
    })
    asked = []
})

afterAll(async () => {
    vi.unstubAllGlobals()
    await store?.close()
    rmSync(dir, { recursive: true, force: true })
})

const browser = () =>
    new Browser(
        {
            [APP]: (request) => auth.handler(request, CLIENT),
            'https://github.com': (request) => github.handle(request),
            'https://accounts.google.com': (request) => google.handle(request)
        },
        APP
    )

const sessionOf = async (b: Browser) => {
    const cookie = [...(b.cookies.get(APP) ?? [])].map(([name, { value }]) => `${name}=${value}`).join('; ')

    return (await auth.getSession(new Headers({ cookie }))).session
}

/** Where the provider's page is, as the sign-in button gets it. */
async function start(b: Browser, provider: 'github' | 'google') {
    const started = await b.fetch(`${APP}/api/auth/sign-in/social`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider, callbackURL: '/projects', errorCallbackURL: '/login' })
    })
    expect(started.status).toBe(200)

    return ((await started.json()) as { url: string }).url
}

/** The callback the provider sends the browser to, not yet followed. */
async function approvedAt(b: Browser, provider: 'github' | 'google') {
    const answered = await b.fetch(await start(b, provider))
    expect(answered.status).toBe(302)

    return new URL(answered.headers.get('location') as string)
}

let sequence = 0

/** A new person at a provider, whose next sign-in is theirs. */
function person(provider: 'github' | 'google', { verified = true, showsEmail = true } = {}) {
    const id = ++sequence
    const email = `${provider}${id}@acme.test`
    const name = `Person ${id}`
    const at = (nowVerified: boolean) => {
        if (provider === 'github') github.login({ id, name, email, verified: nowVerified, showsEmail })
        else google.login({ sub: `google-${id}`, email, name, email_verified: nowVerified })
    }
    at(verified)

    return { email, name, signsIn: at }
}

const signIn = async (b: Browser, provider: 'github' | 'google') => b.navigate(await start(b, provider))

const accountsOf = async (email: string) => {
    // biome-ignore lint/suspicious/noExplicitAny: Store exposes the dialect-specific auth database as unknown.
    const { db, schema } = store.authDatabase as { db: any; schema: Record<string, any> }
    const users: { id: string; email: string }[] = await db.select().from(schema.auth_user)
    const accounts: { userId: string }[] = await db.select().from(schema.auth_account)
    const user = users.find((each) => each.email === email)

    return { user, accounts: accounts.filter(({ userId }) => userId === user?.id) }
}

describe.each(['github', 'google'] as const)('sign-in with %s', (provider) => {
    it('signs in a person whose address is verified, and keeps no token of theirs', async () => {
        const b = browser()
        const who = person(provider)

        expect(await signIn(b, provider)).toEqual({ url: `${APP}/projects` })

        expect((await sessionOf(b))?.user).toMatchObject({
            email: who.email,
            name: who.name,
            emailVerified: true
        })
        expect((await accountsOf(who.email)).accounts).toMatchObject([
            { providerId: provider, accessToken: null, refreshToken: null, idToken: null }
        ])
    })

    it('makes no account for an unverified address, and sends the person back to be told', async () => {
        const b = browser()
        const who = person(provider, { verified: false })

        const { url } = await signIn(b, provider)

        expect(new URL(url).pathname).toBe('/login')
        expect(new URL(url).searchParams.get('error')).toBe('AUTH_EMAIL_UNVERIFIED')
        expect(await sessionOf(b)).toBeNull()
        expect((await accountsOf(who.email)).user).toBeUndefined()
    })

    // Verification is asked of a new account: a known one is told apart by the provider's own id.
    it('signs a known person in again though the provider no longer vouches for the address', async () => {
        const who = person(provider)
        const first = browser()
        await signIn(first, provider)
        who.signsIn(false)
        const again = browser()

        expect(await signIn(again, provider)).toEqual({ url: `${APP}/projects` })

        expect((await sessionOf(again))?.user.id).toBe((await sessionOf(first))?.user.id)
    })

    it('refuses a callback whose state is not the one it sent, and asks the provider nothing', async () => {
        const b = browser()
        const who = person(provider)
        const callback = await approvedAt(b, provider)
        expect(callback.pathname).toBe(`/api/auth/callback/${provider}`)
        callback.searchParams.set('state', 'another-state')
        asked = []

        const { url } = await b.navigate(callback.href)

        expect(new URL(url).searchParams.get('error')).toBe('state_mismatch')
        expect(await sessionOf(b)).toBeNull()
        expect((await accountsOf(who.email)).user).toBeUndefined()
        expect(asked).toEqual([])
    })

    it('refuses a callback in a browser that did not start it', async () => {
        const who = person(provider)
        const callback = await approvedAt(browser(), provider)
        const other = browser()
        asked = []

        const { url } = await other.navigate(callback.href)

        expect(new URL(url).searchParams.get('error')).toBe('state_mismatch')
        expect(await sessionOf(other)).toBeNull()
        expect((await accountsOf(who.email)).user).toBeUndefined()
        expect(asked).toEqual([])
    })
})

describe('sign-in with GitHub, its addresses', () => {
    it('asks to read them, and takes the primary one where the profile shows none', async () => {
        const b = browser()
        const who = person('github', { showsEmail: false })

        await signIn(b, 'github')

        expect(github.authorizeRequests.at(-1)?.searchParams.get('scope')?.split(' ')).toContain('user:email')
        expect((await sessionOf(b))?.user).toMatchObject({ email: who.email, emailVerified: true })
    })

    it('goes by the primary address, not by another that is verified', async () => {
        const b = browser()
        person('github', { verified: false, showsEmail: false })

        const { url } = await signIn(b, 'github')

        expect(new URL(url).searchParams.get('error')).toBe('AUTH_EMAIL_UNVERIFIED')
    })
})
