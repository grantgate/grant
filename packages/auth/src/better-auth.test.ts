// SPDX-License-Identifier: Apache-2.0
// Better Auth as Grant wires it, end to end through HTTP: OIDC sign-in against a fake provider, passkey
// registration and sign-in with a software authenticator, organizations and teams. SQLite always;
// Postgres when GRANT_TEST_PG_URL is set.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openPg, openSqlite, type Store } from '@grantgate/db'
import type { Words } from '@grantgate/words'
import { untold } from '@grantgate/words/testing'
import { Client, type Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { clock as fixed, ids as sequential } from '../../db/src/time.fixtures.ts'
import { createAuthenticator, type SoftwareAuthenticator } from './authenticator.fixtures.ts'
import { type Auth, CLIENT_IP_HEADER, createAuth, isFresh } from './better-auth.ts'
import { Browser } from './browser.fixtures.ts'
import { createFakeIdp, type FakeIdp, type IdpUser } from './fake-idp.fixtures.ts'
import type { Accepted, Invitation } from './invitations.ts'

const APP = 'https://grant.test'
const SECRET = 'test-secret-that-is-long-enough-for-better-auth'
/** The address the server would have resolved for the test browser. */
const CLIENT = '198.51.100.10'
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
if (process.env.GRANT_REQUIRE_PG && !pgUrl) {
    throw new Error('GRANT_REQUIRE_PG is set but GRANT_TEST_PG_URL is not: the Postgres suite would not run.')
}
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
    const logged: Array<[string, string]> = []
    const askedToCreate: Array<{ id: string; isInstanceAdmin: boolean }> = []
    const rolesTaken: Array<{
        userId: string
        projectId: string
        roles: readonly string[]
        actor: string | null
        ip: string | null
        userAgent: string | null
    }> = []
    const removedMembers: Array<{
        organizationId: string
        userId: string
        role: string
        actor: string | null
        ip: string | null
        userAgent: string | null
    }> = []
    const changedRoles: Array<{
        organizationId: string
        userId: string
        before: string
        after: string
        actor: string | null
        ip: string | null
        userAgent: string | null
    }> = []

    const json = (body: unknown): RequestInit => ({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
    })
    const browser = () =>
        new Browser(
            {
                [APP]: (request) => auth.handler(request, CLIENT),
                [idp.issuer]: idp.handle,
                [other.issuer]: other.handle
            },
            APP
        )
    const cookieHeader = (b: Browser) =>
        new Headers({
            cookie: [...(b.cookies.get(APP) ?? [])].map(([name, { value }]) => `${name}=${value}`).join('; ')
        })

    const sessionOf = async (b: Browser) => (await auth.getSession(cookieHeader(b))).session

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

    const rowsOf = async (organizationId: string) => {
        const { db, schema, provider } = store.authDatabase as any
        const { eq } = await import('drizzle-orm')
        const table = schema.auth_member
        const query = db.select().from(table).where(eq(table.organizationId, organizationId))

        return (await (provider === 'pg' ? query : query.all())) as Array<{
            id: string
            userId: string
            role: string
        }>
    }
    /** The library's invitation routes are closed over HTTP: called here as Grant's routes call them. */
    async function invitationCall(server: Auth, b: Browser, path: string, body: any): Promise<Response> {
        const headers = cookieHeader(b)
        const { session } = await server.getSession(headers)
        const userId = session?.user.id as string
        if (path === 'invite-member') {
            const invite = { organizationId: session?.session.activeOrganizationId, ...body }
            const made = await server.invitations.invite(headers, invite, userId)

            return 'refused' in made
                ? Response.json(made.refused, { status: made.refused.status })
                : Response.json(made)
        }
        const found = await server.invitations.find(body.invitationId)
        const taken = found && (await server.invitations.accept(headers, found, userId))
        if (taken?.outcome !== 'joined' || !found) {
            return Response.json({ code: taken?.outcome }, { status: 400 })
        }
        const members = await rowsOf(found.organizationId)

        return Response.json({ member: members.find((member) => member.userId === userId) })
    }

    const to = (b: Browser, path: string, body: unknown) =>
        path === 'invite-member' || path === 'accept-invitation'
            ? invitationCall(auth, b, path, body)
            : b.fetch(`${APP}/api/auth/organization/${path}`, json(body))
    const answer = async <T>(response: Promise<Response>) => (await (await response).json()) as T
    const newOrganization = async (b: Browser) =>
        (await answer<{ id: string }>(to(b, 'create', { name: 'Powers', slug: `powers-${++sequence}` }))).id

    /** Someone new, signed in, whom `b` has invited with `role` and who has accepted. */
    async function joined(b: Browser, organizationId: string, role: string) {
        const who = person()
        const invited = to(b, 'invite-member', { organizationId, email: who.email, role })
        const { id: invitationId } = await answer<{ id: string }>(invited)
        const theirs = browser()
        await signIn(theirs, who)
        const accepted = to(theirs, 'accept-invitation', { invitationId })
        const memberId = (await answer<{ member: { id: string } }>(accepted)).member.id

        return { b: theirs, memberId, userId: (await sessionOf(theirs))?.user.id as string }
    }

    /** What names a refusal's sentence, whose parameters tell nothing its English does not. */
    const wordsOf = async (response: Response) => {
        const { message, words } = (await response.json()) as { message: string; words?: Words }
        expect(untold({ words, detail: message })).toEqual([])

        return words
    }
    const codeOf = async (response: Response) => ({
        status: response.status,
        code: ((await response.json()) as { code?: string }).code
    })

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
            canCreateOrganization: (user) => {
                askedToCreate.push({ id: user.id, isInstanceAdmin: user.isInstanceAdmin })
                return allowOrganizations
            },
            // Flows sign in many times a second from one address; the limit itself is tested below.
            rateLimit: false,
            // Several tests fail on purpose; keep their expected errors out of the output.
            log: (level, message) => logged.push([level, message]),
            onRolesTaken: (taken) => rolesTaken.push(taken),
            onMemberRemoved: (removed) => removedMembers.push(removed),
            onMemberRoleChanged: (change) => changedRoles.push(change)
        })
    })

    afterAll(async () => {
        vi.unstubAllGlobals()
        await store?.close()
        await database.dispose()
    })

    beforeEach(() => {
        allowOrganizations = true
        rolesTaken.length = 0
        removedMembers.length = 0
        changedRoles.length = 0
    })

    it('signs in with OIDC using PKCE, a nonce and a verified ID token', async () => {
        const b = browser()
        const user = person()

        expect(await signIn(b, user)).toEqual({ url: `${APP}/projects` })

        const [authorize] = idp.authorizeRequests.slice(-1)
        expect(authorize?.searchParams.get('code_challenge_method')).toBe('S256')
        expect(authorize?.searchParams.get('nonce')).toBeTruthy()

        const session = await sessionOf(b)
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
        expect(await sessionOf(b)).toBeNull()
    })

    it('never links a second provider to an existing user by email', async () => {
        const user = person()
        const first = browser()
        await signIn(first, user)
        const owner = await sessionOf(first)

        const second = browser()
        const { url } = await signIn(second, { ...user, sub: 'someone-else' }, 'other')

        expect(new URL(url).searchParams.get('error')).toBe('account_not_linked')
        expect(await sessionOf(second)).toBeNull()
        // The original user still signs in normally.
        const again = browser()
        await signIn(again, user)
        expect((await sessionOf(again))?.user.id).toBe(owner?.user.id)
    })

    it('registers a passkey and signs in with it, without the provider', async () => {
        const authenticator = createAuthenticator()
        const b = browser()
        await signIn(b, person())
        const owner = await sessionOf(b)
        expect(await auth.passkeyCount(cookieHeader(b))).toBe(0)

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
        expect(await auth.passkeyCount(cookieHeader(b))).toBe(1)

        const fresh = browser()
        const challenge = (await (
            await fresh.fetch(`${APP}/api/auth/passkey/generate-authenticate-options`)
        ).json()) as Parameters<SoftwareAuthenticator['authenticate']>[0]
        const signedIn = await fresh.fetch(
            `${APP}/api/auth/passkey/verify-authentication`,
            json({ response: await authenticator.authenticate(challenge, APP) })
        )
        expect(signedIn.status).toBe(200)

        const session = await sessionOf(fresh)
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
        expect(await auth.organizations(cookieHeader(b))).toEqual([
            { id: org.id, name: 'Acme', slug: `acme-${sequence}` }
        ])
        const creator = (await sessionOf(b))?.user.id as string
        expect(await auth.memberRole(creator, org.id)).toBe('owner')
        expect(await auth.memberRole(creator.toUpperCase(), org.id.toUpperCase())).toBe('owner')
        expect(await auth.memberRole(crypto.randomUUID(), org.id)).toBeNull()
        expect(await auth.memberRole(creator, 'not-a-uuid')).toBeNull()

        await b.fetch(`${APP}/api/auth/organization/set-active`, json({ organizationId: org.id }))
        expect((await sessionOf(b))?.session.activeOrganizationId).toBe(org.id)

        const team = await b.fetch(`${APP}/api/auth/organization/create-team`, json({ name: 'Approvers' }))
        expect(team.status).toBe(200)
        const { id: teamId } = (await team.json()) as { id: string }
        const me = await sessionOf(b)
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

    it('tells whether a user is instance admin, and never lets them say so themselves', async () => {
        const b = browser()
        await signIn(b, person())
        const me = (await sessionOf(b))?.user

        expect(me?.isInstanceAdmin).toBe(false)
        const update = await b.fetch(`${APP}/api/auth/update-user`, json({ isInstanceAdmin: true }))
        expect(update.status).toBe(400)
        expect((await sessionOf(b))?.user.isInstanceAdmin).toBe(false)

        await b.fetch(`${APP}/api/auth/organization/create`, json({ name: 'A', slug: `a-${sequence}` }))
        expect(askedToCreate.at(-1)).toEqual({ id: me?.id, isInstanceAdmin: false })

        // Setup sets the flag in the database (12 D-12.24); the session and the organization check see it.
        const admin = browser()
        await signIn(admin, person())
        const id = (await sessionOf(admin))?.user.id as string
        await store.saveSetupToken({
            hash: 'setup-hash',
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 60_000)
        })
        expect(
            await store.completeSetup({
                tokenHash: 'setup-hash',
                now: new Date(),
                userId: id,
                organization: { id: crypto.randomUUID(), name: 'First', slug: `first-${sequence}` },
                memberId: crypto.randomUUID()
            })
        ).toBe('completed')
        expect((await sessionOf(admin))?.user.isInstanceAdmin).toBe(true)
        await admin.fetch(`${APP}/api/auth/organization/create`, json({ name: 'B', slug: `b-${sequence}` }))
        expect(askedToCreate.at(-1)).toEqual({ id, isInstanceAdmin: true })
    })

    it('gives no organization a team by itself, and sets the active organization for Grant', async () => {
        const b = browser()
        await signIn(b, person())
        const created = await b.fetch(
            `${APP}/api/auth/organization/create`,
            json({ name: 'Teams', slug: `teams-${sequence}` })
        )
        const { id } = (await created.json()) as { id: string }

        const teams = await b.fetch(`${APP}/api/auth/organization/list-teams?organizationId=${id}`)
        expect(await teams.json()).toEqual([])

        // Not even its owner can delete it yet: its projects and API tokens would outlive it.
        const deleted = await b.fetch(`${APP}/api/auth/organization/delete`, json({ organizationId: id }))
        expect(deleted.status).toBe(404)
        expect(await auth.organizations(cookieHeader(b))).toEqual(
            expect.arrayContaining([expect.objectContaining({ id })])
        )

        expect(await auth.setActiveOrganization(cookieHeader(b), id)).toBeInstanceOf(Headers)
        expect((await sessionOf(b))?.session.activeOrganizationId).toBe(id)
    })

    it('answers null, not an error, once the session has ended', async () => {
        const b = browser()
        await signIn(b, person())
        const headers = cookieHeader(b)

        await b.fetch(`${APP}/api/auth/sign-out`, json({}))
        expect(await auth.organizations(headers)).toBeNull()
        expect(await auth.passkeyCount(headers)).toBeNull()
        expect(await auth.setActiveOrganization(headers, crypto.randomUUID())).toBeNull()
    })

    it('removes the passkey routes when passkeys are off', async () => {
        const off = createAuth({
            database: store.authDatabase,
            baseURL: APP,
            secret: SECRET,
            oidc: [
                {
                    id: 'corp',
                    discoveryUrl: idp.discoveryUrl,
                    clientId: idp.clientId,
                    clientSecret: idp.clientSecret
                }
            ],
            passkey: false,
            rateLimit: false,
            log: () => {}
        })
        const b = new Browser(
            { [APP]: (request) => off.handler(request, CLIENT), [idp.issuer]: idp.handle },
            APP
        )
        idp.login(person())
        const started = await b.fetch(
            `${APP}/api/auth/sign-in/social`,
            json({ provider: 'corp', callbackURL: '/projects', errorCallbackURL: '/login' })
        )
        await b.navigate(((await started.json()) as { url: string }).url)

        expect((await b.fetch(`${APP}/api/auth/passkey/generate-register-options`)).status).toBe(404)
        expect((await b.fetch(`${APP}/api/auth/passkey/generate-authenticate-options`)).status).toBe(404)
        expect(await off.passkeyCount(cookieHeader(b))).toBe(0)
        const userId = (await sessionOf(b))?.user.id as string
        expect(await off.stepUpLacks(userId, true)).toEqual({
            unavailable: 'passkeys are turned off (GRANT_AUTH_PASSKEY=false)'
        })
    })

    it('says what a refused step-up lacks, and logs it with the user id alone', async () => {
        const b = browser()
        await signIn(b, person())
        const userId = (await sessionOf(b))?.user.id as string
        logged.length = 0

        expect(await auth.stepUpLacks(userId, true)).toBe('passkey')
        const authenticator = createAuthenticator()
        const options = (await (
            await b.fetch(`${APP}/api/auth/passkey/generate-register-options`)
        ).json()) as RegisterOptions
        const response = await authenticator.register(options, APP)
        await b.fetch(`${APP}/api/auth/passkey/verify-registration`, json({ response }))
        expect(await auth.stepUpLacks(userId, true)).toBe('confirmation')
        // A read that asks says nothing was refused.
        expect(await auth.stepUpLacks(userId, false)).toBe('confirmation')

        const refused = ['info', `A step-up was refused for account ${userId}`]
        expect(logged.filter(([, message]) => message.startsWith('A step-up'))).toEqual([refused, refused])

        const unusable = createAuth({
            database: store.authDatabase,
            baseURL: APP,
            secret: SECRET,
            passkeyProblem: 'passkeys cannot work at this address',
            log: () => {}
        })
        expect(await unusable.stepUpLacks(userId, true)).toEqual({
            unavailable: 'passkeys cannot work at this address'
        })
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
            }),
            CLIENT
        )
        expect(response.status).toBe(403)
    })

    it('signs out by deleting the session', async () => {
        const b = browser()
        await signIn(b, person())
        const headers = cookieHeader(b)

        expect((await b.fetch(`${APP}/api/auth/sign-out`, json({}))).status).toBe(200)
        expect((await auth.getSession(headers)).session).toBeNull()
    })

    it('keeps origin checks on even under a test runner, and refuses short secrets', async () => {
        expect(process.env.VITEST).toBeTruthy()
        expect(() => createAuth({ database: store.authDatabase, baseURL: APP, secret: 'short' })).toThrow(
            /at least 32/
        )
    })

    it('rate limits per address the server resolved; a client cannot pick its own bucket', async () => {
        const warnings: string[] = []
        const limited = createAuth({
            database: store.authDatabase,
            baseURL: APP,
            secret: SECRET,
            rateLimit: { windowSeconds: 60, max: 3 },
            log: (level, message) => {
                if (level === 'warn') warnings.push(message)
            }
        })
        // The memory store outlives an auth instance, so each database run uses its own addresses.
        const net = name === 'sqlite' ? '203.0.113' : '192.0.2'
        const call = (clientIp: string | null, claimed: string) =>
            limited
                .handler(
                    new Request(`${APP}/api/auth/get-session`, {
                        headers: { [CLIENT_IP_HEADER]: claimed, 'x-forwarded-for': claimed }
                    }),
                    clientIp
                )
                .then((response) => response.status)

        const statuses = []
        for (let attempt = 0; attempt < 5; attempt++) {
            // A new address claimed in either header each time does not buy a new bucket.
            statuses.push(await call(`${net}.7`, `198.51.100.${attempt}`))
        }
        expect(statuses).toEqual([200, 200, 200, 429, 429])
        expect(await call(`${net}.8`, '198.51.100.1')).toBe(200)

        await call(null, '198.51.100.9')
        expect(warnings.some((message) => message.includes('no client address'))).toBe(true)
    })

    it('ends a session older than 30 days on Better Auth routes too, deleting it and its cookie', async () => {
        const b = browser()
        await signIn(b, person())
        const session = await sessionOf(b)
        if (!session) {
            throw new Error('expected a session')
        }
        const late = createAuth({
            database: store.authDatabase,
            baseURL: APP,
            secret: SECRET,
            rateLimit: false,
            clock: { now: () => new Date(session.session.createdAt.getTime() + 31 * 86_400_000) }
        })

        const response = await late.handler(
            new Request(`${APP}/api/auth/get-session`, { headers: cookieHeader(b) }),
            CLIENT
        )

        expect(await response.json()).toBeNull()
        expect(
            response.headers
                .getSetCookie()
                .some((cookie) => /^__Host-grant_session=;.*Max-Age=0/.test(cookie))
        ).toBe(true)
        // The row is gone, so the session is over everywhere, not only for the late clock.
        expect(await sessionOf(b)).toBeNull()
    })

    it('hands back the refreshed session cookie, so daily use keeps the session alive', async () => {
        const b = browser()
        await signIn(b, person())
        const session = await sessionOf(b)
        // Make the session look as if it was last refreshed two days ago.
        const { db, schema } = store.authDatabase as { db: any; schema: Record<string, any> }
        const table = schema.auth_session
        const { eq } = await import('drizzle-orm')
        await db
            .update(table)
            .set({ expiresAt: new Date(Date.now() + 5 * 86_400_000) })
            .where(eq(table.id, session?.session.id))

        const { session: refreshed, headers } = await auth.getSession(cookieHeader(b))

        expect(refreshed?.session.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * 86_400_000)
        expect(
            headers
                .getSetCookie()
                .some((cookie) => cookie.startsWith('__Host-grant_session=') && /Max-Age=604800/.test(cookie))
        ).toBe(true)
    })

    it('says whose a session is without keeping it alive, and nothing once it has ended', async () => {
        const b = browser()
        const user = person()
        await signIn(b, user)
        const session = await sessionOf(b)
        const { db, schema } = store.authDatabase as { db: any; schema: Record<string, any> }
        const table = schema.auth_session
        const { eq } = await import('drizzle-orm')
        const expiresAt = new Date(Date.now() + 5 * 86_400_000)
        const where = eq(table.id, session?.session.id)
        // Due to be refreshed: the next use of it would slide its end two days on.
        await db.update(table).set({ expiresAt }).where(where)

        await expect(auth.peekSession(cookieHeader(b))).resolves.toEqual({
            userId: session?.user.id,
            activeOrganizationId: session?.session.activeOrganizationId
        })
        const [row] = await db.select().from(table).where(where)
        expect(Math.abs(row.expiresAt.getTime() - expiresAt.getTime())).toBeLessThan(1000)

        await db.delete(table).where(where)
        await expect(auth.peekSession(cookieHeader(b))).resolves.toBeNull()
        await expect(auth.peekSession(new Headers())).resolves.toBeNull()
    })

    // `passkey_at` is Grant's own column on Better Auth's table, not one of its fields.
    it('keeps passkey_at through refresh, choosing an organization and revoking, and sends it to nobody', async () => {
        const user = person()
        const b = browser()
        const second = browser()
        await signIn(b, user)
        await signIn(second, user)
        const [mine, theirs] = [await sessionOf(b), await sessionOf(second)]
        const { db, schema } = store.authDatabase as { db: any; schema: Record<string, any> }
        const table = schema.auth_session
        const { eq } = await import('drizzle-orm')
        const row = async (id = mine?.session.id) =>
            (await db.select().from(table).where(eq(table.id, id)))[0]
        expect((await row()).passkeyAt).toBeNull()
        const proved = new Date('2026-12-01T10:00:00.000Z')
        await db
            .update(table)
            .set({ passkeyAt: proved, expiresAt: new Date(Date.now() + 5 * 86_400_000) })
            .where(eq(table.id, mine?.session.id))

        const read = await b.fetch(`${APP}/api/auth/get-session`)
        expect(read.status).toBe(200)
        expect(await read.text()).not.toMatch(/passkey_?at/i)
        // That read refreshed the session.
        expect((await row()).expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * 86_400_000)

        const created = await b.fetch(
            `${APP}/api/auth/organization/create`,
            json({ name: 'Stepped', slug: `stepped-${sequence}` })
        )
        expect(created.status).toBe(200)
        const { id: organizationId } = (await created.json()) as { id: string }
        expect(await auth.setActiveOrganization(cookieHeader(b), organizationId)).not.toBeNull()
        expect((await row()).activeOrganizationId).toBe(organizationId)
        expect((await row()).passkeyAt).toEqual(proved)

        const listed = await b.fetch(`${APP}/api/auth/list-sessions`)
        expect(listed.status).toBe(200)
        const sessions = (await listed.json()) as Array<{ id: string; token: string }>
        expect(JSON.stringify(sessions)).not.toMatch(/passkey_?at/i)

        const token = sessions.find(({ id }) => id === theirs?.session.id)?.token
        expect((await b.fetch(`${APP}/api/auth/revoke-session`, json({ token }))).status).toBe(200)
        expect(await row(theirs?.session.id)).toBeUndefined()
        expect((await row()).passkeyAt).toEqual(proved)
    })

    it('returns no session, without throwing, for a cookie whose session is gone', async () => {
        const b = browser()
        await signIn(b, person())
        const headers = cookieHeader(b)
        await b.fetch(`${APP}/api/auth/sign-out`, json({}))

        await expect(auth.getSession(headers)).resolves.toMatchObject({ session: null })
    })

    it('invites to several teams at once on every dialect', async () => {
        const b = browser()
        await signIn(b, person())
        const org = (await (
            await b.fetch(
                `${APP}/api/auth/organization/create`,
                json({ name: 'Teams', slug: `teams-${sequence}` })
            )
        ).json()) as {
            id: string
        }
        await b.fetch(`${APP}/api/auth/organization/set-active`, json({ organizationId: org.id }))
        const team = async (teamName: string) =>
            (
                (await (
                    await b.fetch(`${APP}/api/auth/organization/create-team`, json({ name: teamName }))
                ).json()) as { id: string }
            ).id
        const teamIds = [await team('Web'), await team('Mobile')]

        const invitee = { email: `invitee${sequence}@acme.test`, role: 'member', teamId: teamIds }
        expect((await to(b, 'invite-member', invitee)).status).toBe(200)
    })

    it('applies the organization limits Grant sets, not the library defaults', async () => {
        const strict = createAuth({
            database: store.authDatabase,
            baseURL: APP,
            secret: SECRET,
            rateLimit: false,
            canCreateOrganization: () => true,
            oidc: [
                {
                    id: 'corp',
                    discoveryUrl: idp.discoveryUrl,
                    clientId: idp.clientId,
                    clientSecret: idp.clientSecret
                }
            ],
            limits: { pendingInvitations: 1 }
        })
        const b = new Browser(
            { [APP]: (request) => strict.handler(request, CLIENT), [idp.issuer]: idp.handle },
            APP
        )
        await signIn(b, person())
        const org = (await (
            await b.fetch(
                `${APP}/api/auth/organization/create`,
                json({ name: 'Small', slug: `small-${sequence}` })
            )
        ).json()) as {
            id: string
        }
        const invite = (email: string) =>
            invitationCall(strict, b, 'invite-member', { email, role: 'member', organizationId: org.id })

        expect((await invite(`a${sequence}@acme.test`)).status).toBe(200)
        expect((await invite(`b${sequence}@acme.test`)).status).toBe(403)
    })

    it('answers 400, never a database error, for ids that are not UUIDs', async () => {
        const b = browser()
        await signIn(b, person())

        for (const [path, body] of [
            ['organization/set-active', { organizationId: 'acme' }],
            ['organization/add-team-member', { teamId: 'x', userId: 'y' }],
            ['passkey/delete-passkey', { id: 'x' }],
            [
                'organization/remove-member',
                { organizationId: '0193f2c4-0000-7000-8000-000000000001', memberIdOrEmail: 'bob' }
            ],
            [
                'organization/update-member-role',
                { memberId: 'bob', role: 'admin', data: { organizationId: 'nested' } }
            ]
        ] as const) {
            const response = await b.fetch(`${APP}/api/auth/${path}`, json(body))
            expect(response.status).toBe(400)
            expect(await response.clone().json()).toMatchObject({ code: 'INVALID_ID' })
            expect(await wordsOf(response)).toMatchObject({ id: 'auth.invalid_id' })
        }

        // An email is not an id: it goes through to Better Auth's own lookup.
        const byEmail = await b.fetch(
            `${APP}/api/auth/organization/remove-member`,
            json({ organizationId: '0193f2c4-0000-7000-8000-000000000001', memberIdOrEmail: 'bob@acme.test' })
        )
        expect(((await byEmail.json()) as { code?: string }).code).not.toBe('INVALID_ID')
    })

    it('lists the organization’s members with names and addresses, the earliest first', async () => {
        const b = browser()
        const owner = person()
        await signIn(b, owner)
        const organizationId = await newOrganization(b)
        // biome-ignore lint/suspicious/noExplicitAny: Store exposes the dialect-specific auth database as unknown.
        const { db, schema, provider } = store.authDatabase as any
        const insert = async (table: string, values: object) => {
            const query = db.insert(schema[table]).values(values)
            await (provider === 'pg' ? query : query.run())
        }
        const member = async (role: string, at: Date) => {
            const [userId, id] = [sequential.next(), sequential.next()]
            const email = `${userId}@acme.test`
            const name = `${role} member`
            await insert('auth_user', { id: userId, name, email, createdAt: at, updatedAt: at })
            await insert('auth_member', { id, organizationId, userId, role, createdAt: at })
            return { id, userId, name, email, role }
        }
        const first = await member('member', new Date(0))
        const second = await member('admin', new Date(1_000))
        const third = await member('owner', new Date(2_000))
        const ownerId = (await sessionOf(b))?.user.id as string

        expect(await auth.members(organizationId)).toEqual([
            first,
            second,
            third,
            { id: expect.any(String), userId: ownerId, name: owner.name, email: owner.email, role: 'owner' }
        ])
    })

    it('keeps no provider tokens', async () => {
        const b = browser()
        await signIn(b, person())
        const user = await sessionOf(b)
        const { db, schema } = store.authDatabase as { db: any; schema: Record<string, any> }
        const { eq } = await import('drizzle-orm')
        const [account] = await db
            .select()
            .from(schema.auth_account)
            .where(eq(schema.auth_account.userId, user?.user.id))

        expect(account).toMatchObject({
            providerId: 'corp',
            accessToken: null,
            refreshToken: null,
            idToken: null
        })
    })

    it('keeps passkey sign-in working when the authenticator counter passes 2^31', async () => {
        const authenticator = createAuthenticator({ counter: 2 ** 31 + 5 })
        const b = browser()
        await signIn(b, person())
        const options = (await (
            await b.fetch(`${APP}/api/auth/passkey/generate-register-options`)
        ).json()) as RegisterOptions
        await b.fetch(
            `${APP}/api/auth/passkey/verify-registration`,
            json({ response: await authenticator.register(options, APP) })
        )

        const fresh = browser()
        const challenge = (await (
            await fresh.fetch(`${APP}/api/auth/passkey/generate-authenticate-options`)
        ).json()) as Parameters<SoftwareAuthenticator['authenticate']>[0]
        const signedIn = await fresh.fetch(
            `${APP}/api/auth/passkey/verify-authentication`,
            json({ response: await authenticator.authenticate(challenge, APP) })
        )
        expect(signedIn.status).toBe(200)
    })

    it('names GRANT_BASE_URL when it is not a usable URL', () => {
        expect(() =>
            createAuth({ database: store.authDatabase, baseURL: 'grant.example.com', secret: SECRET })
        ).toThrow(/GRANT_BASE_URL must be an absolute URL/)
        expect(() =>
            createAuth({ database: store.authDatabase, baseURL: 'ftp://grant.example.com', secret: SECRET })
        ).toThrow(/GRANT_BASE_URL must start with https:\/\//)
    })

    it('ends sessions 30 days after sign-in even if they were used every day', async () => {
        const b = browser()
        await signIn(b, person())
        const session = await sessionOf(b)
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

        await expect(later(31).peekSession(cookieHeader(b))).resolves.toBeNull()
        expect((await later(29).getSession(cookieHeader(b))).session).not.toBeNull()
        expect((await later(31).getSession(cookieHeader(b))).session).toBeNull()

        // Signed in just now, with a provider: that meets no step-up.
        expect(isFresh(session, new Date(started))).toBe(false)
    })

    it('keeps the new session cookie when a sign-in arrives with a session past 30 days', async () => {
        const authenticator = createAuthenticator()
        const b = browser()
        await signIn(b, person())
        const old = await sessionOf(b)
        const options = (await (
            await b.fetch(`${APP}/api/auth/passkey/generate-register-options`)
        ).json()) as RegisterOptions
        await b.fetch(
            `${APP}/api/auth/passkey/verify-registration`,
            json({ response: await authenticator.register(options, APP) })
        )

        const late = createAuth({
            database: store.authDatabase,
            baseURL: APP,
            secret: SECRET,
            rateLimit: false,
            clock: { now: () => new Date((old?.session.createdAt.getTime() ?? 0) + 31 * 86_400_000) }
        })
        const f = new Browser({ [APP]: (request) => late.handler(request, CLIENT) }, APP)
        const challenge = (await (
            await f.fetch(`${APP}/api/auth/passkey/generate-authenticate-options`)
        ).json()) as Parameters<SoftwareAuthenticator['authenticate']>[0]
        // The sign-in request still carries the old session cookie, as a browser would.
        const cookies = [...(f.cookies.get(APP) ?? []), ...(b.cookies.get(APP) ?? [])].map(
            ([name, { value }]) => `${name}=${value}`
        )
        const response = await late.handler(
            new Request(`${APP}/api/auth/passkey/verify-authentication`, {
                method: 'POST',
                headers: { cookie: cookies.join('; '), origin: APP, 'content-type': 'application/json' },
                body: JSON.stringify({ response: await authenticator.authenticate(challenge, APP) })
            }),
            CLIENT
        )

        expect(response.status).toBe(200)
        const sessionCookies = response.headers
            .getSetCookie()
            .filter((cookie) => cookie.startsWith('__Host-grant_session='))
        expect(sessionCookies).toHaveLength(1)
        expect(sessionCookies[0]).not.toMatch(/^__Host-grant_session=;/)
    })

    describe('a passkey sign-in, the proof of step-up (12 §6)', () => {
        const table = async (name: 'auth_session' | 'auth_member') => {
            const { db, schema } = store.authDatabase as { db: any; schema: Record<string, any> }
            return { db, table: schema[name], ...(await import('drizzle-orm')) }
        }
        const rows = async (userId: string) => {
            const { db, table: sessions, eq } = await table('auth_session')
            return (await db.select().from(sessions).where(eq(sessions.userId, userId))) as Array<{
                id: string
            }>
        }

        /** A signed-in browser whose person has registered a passkey. */
        async function enrolled(who = person()) {
            const authenticator = createAuthenticator()
            const b = browser()
            await signIn(b, who)
            const options = (await (
                await b.fetch(`${APP}/api/auth/passkey/generate-register-options`)
            ).json()) as RegisterOptions
            const response = await authenticator.register(options, APP)
            const registered = await b.fetch(
                `${APP}/api/auth/passkey/verify-registration`,
                json({ response })
            )
            expect(registered.status).toBe(200)

            return { b, authenticator, userId: (await sessionOf(b))?.user.id as string }
        }

        /** What the confirm dialog does: asks for a challenge and signs it. */
        async function prove(b: Browser, authenticator: SoftwareAuthenticator, userVerified = true) {
            const options = (await (
                await b.fetch(`${APP}/api/auth/passkey/generate-authenticate-options`)
            ).json()) as Parameters<SoftwareAuthenticator['authenticate']>[0]
            const response = await authenticator.authenticate(options, APP, { userVerified })

            return b.fetch(`${APP}/api/auth/passkey/verify-authentication`, json({ response }))
        }

        it('marks the session with when it was made, as no other sign-in or a registration does', async () => {
            const { b, authenticator, userId } = await enrolled()
            expect((await sessionOf(b))?.session.passkeyAt).toBeNull()
            expect(await rows(userId)).toHaveLength(1)

            const before = Date.now()
            expect((await prove(b, authenticator)).status).toBe(200)

            const session = await sessionOf(b)
            const proved = session?.session.passkeyAt?.getTime() as number
            expect(proved).toBeGreaterThanOrEqual(before)
            expect(proved).toBeLessThanOrEqual(Date.now())
            // The proof is the session's start: a deadline counted from either is the same.
            expect(proved).toBe(session?.session.createdAt.getTime())
            expect(session && isFresh(session, new Date())).toBe(true)
        })

        it('refuses an answer for which the authenticator did not verify the person', async () => {
            const { b, authenticator, userId } = await enrolled()
            const held = await rows(userId)

            expect((await prove(b, authenticator, false)).status).toBe(400)
            expect(await rows(userId)).toEqual(held)
            expect((await sessionOf(b))?.session.passkeyAt).toBeNull()

            // Adding one beside it needs a proof first.
            expect((await prove(b, authenticator)).status).toBe(200)
            const options = (await (
                await b.fetch(`${APP}/api/auth/passkey/generate-register-options`)
            ).json()) as RegisterOptions
            const response = await createAuthenticator().register(options, APP, { userVerified: false })
            const registered = await b.fetch(
                `${APP}/api/auth/passkey/verify-registration`,
                json({ response })
            )
            expect(registered.status).toBe(400)
            expect(await auth.passkeyCount(cookieHeader(b))).toBe(1)
        })

        it('replaces the session it was made from, and another tab carries on with the new one', async () => {
            const { b, authenticator, userId } = await enrolled()
            const old = (await sessionOf(b))?.session.id
            const replaced = cookieHeader(b)

            expect((await prove(b, authenticator)).status).toBe(200)

            // The tabs share the cookie jar.
            const session = (await sessionOf(b))?.session
            expect(session?.id).not.toBe(old)
            expect((await rows(userId)).map(({ id }) => id)).toEqual([session?.id])

            // A request that was on its way with the old cookie: signed out, and the new cookie left alone.
            const onCookie = (headers: Headers) =>
                headers.getSetCookie().filter((line) => line.startsWith('__Host-grant_session='))
            const late = await auth.getSession(replaced)
            expect(late.session).toBeNull()
            expect(onCookie(late.headers)).toEqual([])
            const own = await auth.handler(
                new Request(`${APP}/api/auth/get-session`, { headers: replaced }),
                CLIENT
            )
            expect(own.status).toBe(200)
            expect(onCookie(own.headers)).toEqual([])
            expect(await own.json()).toBeNull()

            // A cookie whose session ended any other way is still removed.
            const gone = cookieHeader(b)
            expect((await b.fetch(`${APP}/api/auth/sign-out`, json({}))).status).toBe(200)
            expect(onCookie((await auth.getSession(gone)).headers)).toEqual([
                expect.stringContaining('Max-Age=0')
            ])
        })

        it('keeps the organization the person works in only while they are a member of it', async () => {
            const { b, authenticator, userId } = await enrolled()
            const created = await b.fetch(
                `${APP}/api/auth/organization/create`,
                json({ name: 'Proved', slug: `proved-${sequence}` })
            )
            const { id: organizationId } = (await created.json()) as { id: string }
            expect(await auth.setActiveOrganization(cookieHeader(b), organizationId)).not.toBeNull()

            await prove(b, authenticator)
            expect((await sessionOf(b))?.session.activeOrganizationId).toBe(organizationId)

            const { db, table: members, eq } = await table('auth_member')
            await db.delete(members).where(eq(members.userId, userId))
            expect((await prove(b, authenticator)).status).toBe(200)
            expect((await sessionOf(b))?.session.activeOrganizationId).toBeNull()
        })

        it('refuses the passkey of another account while somebody is signed in, and changes nothing', async () => {
            const theirs = await enrolled()
            const held = await rows(theirs.userId)
            const b = browser()
            await signIn(b, person())
            const mine = (await sessionOf(b))?.session
            const cookie = cookieHeader(b).get('cookie')

            const refused = await prove(b, theirs.authenticator)

            expect(refused.status).toBe(403)
            expect(await refused.clone().json()).toMatchObject({ code: 'AUTH_PASSKEY_OF_ANOTHER_ACCOUNT' })
            expect(await wordsOf(refused)).toEqual({ id: 'auth.passkey_of_another_account' })
            expect((await sessionOf(b))?.session).toEqual(mine)
            expect(cookieHeader(b).get('cookie')).toContain(cookie?.split('=')[1]?.split(';')[0])
            expect(await rows(theirs.userId)).toEqual(held)

            // Signed out, it signs its owner in.
            const fresh = browser()
            expect((await prove(fresh, theirs.authenticator)).status).toBe(200)
            expect((await sessionOf(fresh))?.user.id).toBe(theirs.userId)
        })

        it('signs in though the old session cannot be ended, and says so without quoting why', async () => {
            const { b, authenticator, userId } = await enrolled()
            const lines: string[] = []
            const logged = createAuth({
                database: store.authDatabase,
                baseURL: APP,
                secret: SECRET,
                rateLimit: false,
                log: (_, message) => lines.push(message)
            })
            const tab = new Browser({ [APP]: (request) => logged.handler(request, CLIENT) }, APP)
            tab.cookies.set(APP, new Map(b.cookies.get(APP)))
            const unblock = await blockSessionDeletes()

            try {
                expect((await prove(tab, authenticator)).status).toBe(200)
                expect(
                    (await logged.getSession(cookieHeader(tab))).session?.session.passkeyAt
                ).toBeInstanceOf(Date)
                expect(await rows(userId)).toHaveLength(2)
                expect(lines).toEqual([expect.stringContaining('could not end the session it replaced')])
            } finally {
                await unblock()
            }
        })

        /** Sessions can no longer be deleted, until what this returns is called. */
        async function blockSessionDeletes() {
            const { db, sql } = await table('auth_session')
            const run = (text: string) =>
                name === 'sqlite' ? db.run(sql.raw(text)) : db.execute(sql.raw(text))

            if (name === 'sqlite') {
                await run(
                    "CREATE TRIGGER stuck BEFORE DELETE ON auth_session BEGIN SELECT RAISE(ABORT, 'stuck'); END"
                )
            } else {
                await run(
                    "CREATE FUNCTION stuck() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'stuck'; END $$"
                )
                await run(
                    'CREATE TRIGGER stuck BEFORE DELETE ON auth_session FOR EACH ROW EXECUTE FUNCTION stuck()'
                )
            }

            return async () => {
                await run(name === 'sqlite' ? 'DROP TRIGGER stuck' : 'DROP TRIGGER stuck ON auth_session')
                if (name !== 'sqlite') await run('DROP FUNCTION stuck()')
            }
        }

        const sessionCookies = (headers: Headers) =>
            headers.getSetCookie().filter((line) => line.startsWith('__Host-grant_session='))

        /**
         * A sign-in that has replaced a session which still answers, as it does between being marked and
         * being deleted: what a slow request on its way with the old cookie can meet.
         */
        async function replacedButAnswering() {
            const { b, authenticator, userId } = await enrolled()
            const replaced = cookieHeader(b)
            const old = (await sessionOf(b))?.session.id as string
            const created = await b.fetch(
                `${APP}/api/auth/organization/create`,
                json({ name: 'Slow', slug: `slow-${sequence}` })
            )
            const { id: organizationId } = (await created.json()) as { id: string }
            const unblock = await blockSessionDeletes()
            try {
                expect((await prove(b, authenticator)).status).toBe(200)
            } finally {
                await unblock()
            }
            expect(await rows(userId)).toHaveLength(2)

            return { replaced, old, organizationId }
        }

        it('does not send the replaced cookie back to a request that was changing the organization', async () => {
            const { replaced, organizationId } = await replacedButAnswering()

            const changed = await auth.setActiveOrganization(replaced, organizationId)

            expect(changed && sessionCookies(changed)).toEqual([])
        })

        it.each([
            ['an app request', async (headers: Headers) => (await auth.getSession(headers)).headers],
            [
                'a request to Better Auth',
                async (headers: Headers) => {
                    const request = new Request(`${APP}/api/auth/get-session`, { headers })
                    return (await auth.handler(request, CLIENT)).headers
                }
            ]
        ])('keeps the new cookie when %s finds the replaced session past its age', async (_what, send) => {
            const { replaced, old } = await replacedButAnswering()
            const { db, table: sessions, eq } = await table('auth_session')
            const createdAt = new Date(Date.now() - 31 * 86_400_000)
            await db.update(sessions).set({ createdAt }).where(eq(sessions.id, old))

            expect(sessionCookies(await send(replaced))).toEqual([])
        })

        it('cannot be claimed by the browser, and is sent to nobody', async () => {
            const { b, authenticator } = await enrolled()

            const claimed = await b.fetch(
                `${APP}/api/auth/update-session`,
                json({ passkeyAt: '2030-01-01T00:00:00.000Z' })
            )
            expect(claimed.status).toBe(400)
            expect((await sessionOf(b))?.session.passkeyAt).toBeNull()

            await prove(b, authenticator)
            for (const path of ['get-session', 'list-sessions']) {
                const read = await b.fetch(`${APP}/api/auth/${path}`)
                expect(read.status).toBe(200)
                expect(await read.text()).not.toMatch(/passkey_?at/i)
            }
        })

        const needsProof = { status: 403, code: 'auth.step_up_required' }
        const askToAdd = (b: Browser) => b.fetch(`${APP}/api/auth/passkey/generate-register-options`)
        const add = (b: Browser, response: unknown, more: object = {}) =>
            b.fetch(`${APP}/api/auth/passkey/verify-registration`, json({ response, ...more }))
        const listed = async (b: Browser) =>
            (await (await b.fetch(`${APP}/api/auth/passkey/list-user-passkeys`)).json()) as Array<{
                id: string
                name?: string
            }>
        /** Signed in, with no passkey yet, and a challenge to answer. */
        const answered = async (b: Browser) => {
            const options = (await (await askToAdd(b)).json()) as RegisterOptions

            return createAuthenticator().register(options, APP)
        }
        async function setSession(userId: string, values: Record<string, unknown>) {
            const { db, table: sessions, eq } = await table('auth_session')
            await db.update(sessions).set(values).where(eq(sessions.userId, userId))
        }
        const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000)

        it('adds, renames and removes beside a passkey only with a passkey proof, and logs it', async () => {
            const { b, authenticator, userId } = await enrolled()
            const [first] = await listed(b)
            const rename = json({ id: first?.id, name: 'Renamed' })
            const remove = (id: string | undefined) =>
                b.fetch(`${APP}/api/auth/passkey/delete-passkey`, json({ id }))
            logged.length = 0

            expect(await codeOf(await askToAdd(b))).toEqual(needsProof)
            expect(await codeOf(await add(b, {}))).toEqual(needsProof)
            expect(await codeOf(await remove(first?.id))).toEqual(needsProof)
            expect(await codeOf(await b.fetch(`${APP}/api/auth/passkey/update-passkey`, rename))).toEqual(
                needsProof
            )
            expect(await listed(b)).toEqual([first])
            const refused = `A passkey change that needs a passkey proof was refused for account ${userId}`
            expect(logged).toEqual(Array(4).fill(['info', refused]))
            expect(await wordsOf(await remove(first?.id))).toEqual({
                id: 'auth.step_up_required.passkey_change'
            })

            await prove(b, authenticator)
            logged.length = 0
            expect((await add(b, await answered(b))).status).toBe(200)
            expect((await b.fetch(`${APP}/api/auth/passkey/update-passkey`, rename)).status).toBe(200)
            expect((await remove(first?.id)).status).toBe(200)
            expect(await listed(b)).toHaveLength(1)
            expect(logged).toEqual([
                ['info', `A passkey was added to account ${userId}`],
                ['info', `A passkey was removed from account ${userId}`]
            ])
        })

        it('lets a proof count for five minutes, at both steps of adding', async () => {
            const { b, authenticator, userId } = await enrolled()
            await prove(b, authenticator)

            await setSession(userId, { passkeyAt: minutesAgo(4) })
            const response = await answered(b)

            await setSession(userId, { passkeyAt: minutesAgo(6) })
            expect(await codeOf(await add(b, response))).toEqual(needsProof)
            expect(await codeOf(await askToAdd(b))).toEqual(needsProof)
            expect(await listed(b)).toHaveLength(1)
        })

        it('asks a person with no passkey for a recent sign-in, and signs nobody in by adding', async () => {
            const b = browser()
            await signIn(b, person())
            const userId = (await sessionOf(b))?.user.id as string

            const response = await answered(b)
            expect(await codeOf(await add(b, response, { createSession: true }))).toEqual({
                status: 400,
                code: 'AUTH_PASSKEY_NO_SIGN_IN'
            })
            expect(await wordsOf(await add(b, response, { createSession: true }))).toEqual({
                id: 'auth.passkey_no_sign_in'
            })
            expect(await rows(userId)).toHaveLength(1)

            await setSession(userId, { createdAt: minutesAgo(6) })
            // The dashboard words this one, so the code is pinned here.
            const stale = { status: 403, code: 'SESSION_NOT_FRESH' }
            expect(await codeOf(await askToAdd(b))).toEqual(stale)
            expect(await codeOf(await add(b, response))).toEqual(stale)
            expect(await listed(b)).toEqual([])
        })

        /** One person in two browsers, both signed in before any passkey was added. */
        async function twice() {
            const user = person()
            const first = browser()
            const second = browser()
            await signIn(first, user)
            await signIn(second, user)
            const userId = (await sessionOf(first))?.user.id as string

            return { first, second, userId }
        }

        it('keeps a second first passkey out, whether it comes after or at the same time', async () => {
            const later = await twice()
            const kept = await answered(later.first)
            const late = await answered(later.second)
            expect((await add(later.first, kept)).status).toBe(200)
            expect(await codeOf(await add(later.second, late))).toEqual(needsProof)
            expect(await listed(later.first)).toHaveLength(1)

            for (let round = 0; round < 3; round += 1) {
                const { first, second } = await twice()
                const responses = [await answered(first), await answered(second)]
                const statuses = (
                    await Promise.all([add(first, responses[0]), add(second, responses[1])])
                ).map((response) => response.status)

                expect(statuses.filter((status) => status === 200)).toHaveLength(1)
                expect([403, 409]).toContain(statuses.find((status) => status !== 200))
                expect(await listed(first)).toHaveLength(1)
            }
        })

        /** The same person on a second device, signed in with the passkey. */
        async function elsewhere(authenticator: SoftwareAuthenticator) {
            const other = browser()
            expect((await prove(other, authenticator)).status).toBe(200)

            return other
        }
        const withdrawn = new Date(1000)
        const remove = (b: Browser, id: string | undefined) =>
            b.fetch(`${APP}/api/auth/passkey/delete-passkey`, json({ id }))

        it('withdraws the proof of the other sessions when a passkey is removed, and of no other', async () => {
            const who = person()
            const { b, authenticator } = await enrolled(who)
            const other = await elsewhere(authenticator)
            const unproven = browser()
            await signIn(unproven, who)
            const someone = await enrolled()
            await prove(someone.b, someone.authenticator)
            await prove(b, authenticator)
            const [first] = await listed(b)
            expect((await add(b, await answered(b))).status).toBe(200)

            expect((await remove(b, first?.id)).status).toBe(200)

            expect((await sessionOf(b))?.session.passkeyAt).not.toBeNull()
            expect((await sessionOf(someone.b))?.session.passkeyAt).not.toEqual(withdrawn)
            expect((await sessionOf(unproven))?.session.passkeyAt).toBeNull()
            // Still signed in, and no longer able to confirm with what was removed.
            expect((await sessionOf(other))?.session.passkeyAt).toEqual(withdrawn)
            expect(await codeOf(await askToAdd(other))).toEqual(needsProof)
        })

        it('lets a session whose proof was withdrawn add no passkey, though the account has none left', async () => {
            const { b, authenticator } = await enrolled()
            const other = await elsewhere(authenticator)
            // Asked for while the other session was still proven.
            const asked = await answered(other)
            await prove(b, authenticator)
            const [only] = await listed(b)

            expect((await remove(b, only?.id)).status).toBe(200)

            const signInAgain = { status: 403, code: 'AUTH_PASSKEY_SIGN_IN_AGAIN' }
            expect(await codeOf(await askToAdd(other))).toEqual(signInAgain)
            expect(await codeOf(await add(other, asked))).toEqual(signInAgain)
            expect(await wordsOf(await askToAdd(other))).toEqual({ id: 'auth.passkey_sign_in_again' })
            expect(await listed(b)).toEqual([])
            // The session that removed it keeps its own proof, and can add one.
            expect((await add(b, await answered(b))).status).toBe(200)
        })

        /**
         * The database does `body` at `event`, such as `AFTER DELETE ON auth_passkey`, until what this returns
         * is called: what another request would have done at that point.
         */
        async function databaseDoes(event: string, body: string) {
            const { db, sql } = await table('auth_session')
            const run = (text: string) =>
                name === 'sqlite' ? db.run(sql.raw(text)) : db.execute(sql.raw(text))

            if (name === 'sqlite') {
                await run(`CREATE TRIGGER meanwhile ${event} BEGIN ${body}; END`)
            } else {
                const action = body.startsWith('SELECT RAISE') ? "RAISE EXCEPTION 'stuck'" : body
                await run(
                    `CREATE FUNCTION meanwhile() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${action}; RETURN COALESCE(NEW, OLD); END $$`
                )
                await run(`CREATE TRIGGER meanwhile ${event} FOR EACH ROW EXECUTE FUNCTION meanwhile()`)
            }

            return async () => {
                const on = name === 'sqlite' ? '' : ` ON ${event.split(' ON ')[1]}`
                await run(`DROP TRIGGER meanwhile${on}`)
                if (name !== 'sqlite') await run('DROP FUNCTION meanwhile()')
            }
        }
        const ends = (sessionId: string | undefined) => `DELETE FROM auth_session WHERE id = '${sessionId}'`

        /** A passkey to remove, the session that removes it, and another one with a proof. */
        async function removing() {
            const { b, authenticator } = await enrolled()
            const other = await elsewhere(authenticator)
            await prove(b, authenticator)
            const [first] = await listed(b)
            const remover = (await sessionOf(b))?.session.id
            const bystander = (await sessionOf(other))?.session.id

            return { b, other, passkey: first?.id, remover, bystander }
        }

        it('gives no proof to a sign-in whose passkey was removed while it was checked', async () => {
            const { authenticator } = await enrolled()
            // Removes the passkey between the check of the answer and the end of the sign-in.
            const done = await databaseDoes(
                'AFTER INSERT ON auth_session',
                'DELETE FROM auth_passkey WHERE user_id = NEW.user_id'
            )

            try {
                const other = await elsewhere(authenticator)
                const made = await sessionOf(other)
                expect(made).not.toBeNull()
                expect(made?.session.passkeyAt).toEqual(withdrawn)
            } finally {
                await done()
            }
        })

        it('withdraws the proofs before the passkey is deleted, and can be tried again', async () => {
            const { b, other, passkey } = await removing()
            const done = await databaseDoes('BEFORE DELETE ON auth_passkey', "SELECT RAISE(ABORT, 'stuck')")

            try {
                await expect(remove(b, passkey)).rejects.toThrow('auth_passkey')
            } finally {
                await done()
            }

            expect(await listed(b)).toHaveLength(1)
            expect((await sessionOf(other))?.session.passkeyAt).toEqual(withdrawn)
            expect((await remove(b, passkey)).status).toBe(200)
            expect(await listed(b)).toEqual([])
        })

        it.each([
            ['', false],
            [', though the removing session has ended by then, signed out or confirmed elsewhere', true]
        ])('withdraws once more a proof made while the passkey was being removed%s', async (_what, gone) => {
            const { b, other, passkey, remover, bystander } = await removing()
            const proofs = `UPDATE auth_session SET passkey_at = (SELECT passkey_at FROM auth_session WHERE id = '${remover}') WHERE id = '${bystander}'`
            const done = await databaseDoes(
                'AFTER DELETE ON auth_passkey',
                gone ? `${proofs}; ${ends(remover)}` : proofs
            )

            try {
                expect((await remove(b, passkey)).status).toBe(200)
            } finally {
                await done()
            }

            expect((await sessionOf(other))?.session.passkeyAt).toEqual(withdrawn)
        })

        it('lets the next first registration in though the session of a failed one ended meanwhile', async () => {
            const who = person()
            const first = browser()
            await signIn(first, who)
            const response = await answered(first)
            // Signed out in another tab once the registration holds the account.
            const registering = (await sessionOf(first))?.session.id
            const done = await databaseDoes('AFTER INSERT ON auth_verification', ends(registering))

            try {
                expect((await add(first, response)).status).toBe(401)
            } finally {
                await done()
            }

            const again = browser()
            await signIn(again, who)
            expect((await add(again, await answered(again))).status).toBe(200)
        })

        it('refuses a change that a page sends for someone who is no longer the one signed in', async () => {
            const { b, authenticator } = await enrolled()
            await prove(b, authenticator)
            const [first] = await listed(b)
            const userId = (await sessionOf(b))?.user.id as string
            const sentFor = (viewer: string, init: RequestInit = {}) => ({
                ...init,
                headers: { ...(init.headers as Record<string, string>), 'x-grant-viewer': viewer }
            })
            const changed = { status: 409, code: 'auth.session_changed' }
            const removal = json({ id: first?.id })
            const url = `${APP}/api/auth/passkey`

            expect(
                await codeOf(await b.fetch(`${url}/generate-register-options`, sentFor('someone-else')))
            ).toEqual(changed)
            expect(
                await codeOf(await b.fetch(`${url}/delete-passkey`, sentFor('someone-else', removal)))
            ).toEqual(changed)
            expect(await listed(b)).toHaveLength(1)
            expect((await b.fetch(`${url}/delete-passkey`, sentFor(userId, removal))).status).toBe(200)
        })

        it('adds no first passkey for a page that was opened for someone else', async () => {
            const b = browser()
            await signIn(b, person())
            const userId = (await sessionOf(b))?.user.id as string
            const response = await answered(b)
            const addFor = (viewer: string) => {
                const init = json({ response })
                const headers = { ...(init.headers as Record<string, string>), 'x-grant-viewer': viewer }

                return b.fetch(`${APP}/api/auth/passkey/verify-registration`, { ...init, headers })
            }

            expect(await codeOf(await addFor('someone-else'))).toEqual({
                status: 409,
                code: 'auth.session_changed'
            })
            expect(await wordsOf(await addFor('someone-else'))).toEqual({ id: 'auth.session_changed.change' })
            expect(await listed(b)).toEqual([])
            // Nothing holds the account for it: the person signed in adds one at once.
            expect((await addFor(userId)).status).toBe(200)
            expect(await listed(b)).toHaveLength(1)
        })

        it('waits while another registration holds the account, and takes over one left behind', async () => {
            const { first, userId } = await twice()
            const response = await answered(first)
            const { db, schema } = store.authDatabase as { db: any; schema: Record<string, any> }
            const hold = (expiresAt: Date) =>
                db.insert(schema.auth_verification).values({
                    id: userId,
                    identifier: `adding-passkey:${userId}`,
                    value: 'held',
                    expiresAt,
                    createdAt: new Date(),
                    updatedAt: new Date()
                })

            await hold(new Date(Date.now() + 60_000))
            const busy = await add(first, response)
            expect(await codeOf(busy.clone())).toEqual({ status: 409, code: 'AUTH_PASSKEY_BUSY' })
            expect(await wordsOf(busy)).toEqual({ id: 'auth.passkey_busy' })

            const { eq } = await import('drizzle-orm')
            await db.delete(schema.auth_verification).where(eq(schema.auth_verification.id, userId))
            await hold(minutesAgo(1))
            // The refused attempt used up its challenge.
            expect((await add(first, await answered(first))).status).toBe(200)
        })

        /** Answers each insert of a hold with `attempt`, until what this returns is called. */
        function onHold(attempt: (insert: () => any, row: { id: string }) => Promise<unknown>) {
            const { db } = store.authDatabase as { db: any }
            const insert = db.insert.bind(db)
            const spy = vi.spyOn(db, 'insert').mockImplementation((into: any) => ({
                values: (row: any) =>
                    row.value === 'held'
                        ? { returning: () => attempt(() => insert(into).values(row), row) }
                        : insert(into).values(row)
            }))

            return () => spy.mockRestore()
        }

        it.each([
            ['adds its passkey when that one added none', false, { status: 200 }],
            ['asks for a proof when that one had added a passkey', true, needsProof]
        ])(
            'takes a hold let go between its refusal and the look for it, and %s',
            async (_then, added, answer) => {
                const { first, second } = await twice()
                const ahead = await answered(first)
                const response = await answered(second)
                if (added) expect((await add(first, ahead)).status).toBe(200)
                const { db, schema } = store.authDatabase as { db: any; schema: Record<string, any> }
                const { eq } = await import('drizzle-orm')
                const holds = schema.auth_verification
                let attempts = 0
                const done = onHold(async (insert, row) => {
                    attempts += 1
                    if (attempts > 1) return insert().returning()

                    // The other registration holds the account, so this insert meets the database's own key.
                    await insert()
                    try {
                        return await insert().returning()
                    } finally {
                        await db.delete(holds).where(eq(holds.id, row.id))
                    }
                })

                try {
                    expect(await codeOf(await add(second, response))).toEqual(answer)
                } finally {
                    done()
                }
                expect(attempts).toBe(2)
                expect(await listed(second)).toHaveLength(1)
            }
        )

        it('passes on an error of the database itself after a few tries, never as busy', async () => {
            const { first } = await twice()
            const response = await answered(first)
            let attempts = 0
            const done = onHold(async () => {
                attempts += 1
                throw new Error('the disk is full')
            })

            try {
                await expect(add(first, response)).rejects.toThrow('the disk is full')
            } finally {
                done()
            }
            expect(attempts).toBe(3)
        })

        /** A request with `b`'s session to a server set up without passkeys. */
        const withoutPasskeys = (b: Browser, path: string, body: unknown) => {
            const server = createAuth({
                database: store.authDatabase,
                baseURL: APP,
                secret: SECRET,
                passkey: false,
                rateLimit: false,
                log: () => {}
            })
            const headers = cookieHeader(b)
            headers.set('origin', APP)
            headers.set('content-type', 'application/json')
            const url = `${APP}/api/auth/organization/${path}`

            return server.handler(new Request(url, { ...json(body), headers }), CLIENT)
        }

        it('gives the role of owner or admin, to a member or by invitation, only with a proof', async () => {
            const { b, authenticator, userId } = await enrolled()
            const organizationId = await newOrganization(b)
            const invite = (role: unknown) =>
                to(b, 'invite-member', { organizationId, email: person().email, role })
            // Someone joins as a member, which takes no passkey.
            const them = await joined(b, organizationId, 'member')
            const give = (role: unknown) =>
                to(b, 'update-member-role', { organizationId, memberId: them.memberId, role })
            const held = () => auth.memberRole(them.userId, organizationId)
            logged.length = 0

            for (const role of ['admin', 'owner', ['member', 'admin'], 'member, owner']) {
                expect([role, await codeOf(await give(role))]).toEqual([role, needsProof])
                expect([role, await codeOf(await invite(role))]).toEqual([role, needsProof])
            }
            expect(await wordsOf(await give('admin'))).toEqual({
                id: 'auth.step_up_required.role',
                params: { minutes: 5 }
            })
            expect(await held()).toBe('member')
            expect(changedRoles).toEqual([])
            expect(logged).toContainEqual(['info', `A step-up was refused for account ${userId}`])

            expect((await prove(b, authenticator)).status).toBe(200)
            expect((await invite('owner')).status).toBe(200)
            expect((await give('owner')).status).toBe(200)
            expect(await held()).toBe('owner')

            // A proof counts for five minutes. What gives nobody more takes none.
            await setSession(userId, { passkeyAt: minutesAgo(6) })
            expect((await give('owner')).status).toBe(200)
            expect((await give('admin')).status).toBe(200)
            expect((await give('admin')).status).toBe(200)
            expect(await codeOf(await give('owner'))).toEqual(needsProof)
            expect((await give('member')).status).toBe(200)
            expect(await codeOf(await give('admin'))).toEqual(needsProof)
            expect(await held()).toBe('member')
        })

        it('leaves those the endpoint refuses to it, and logs no step-up for them', async () => {
            const { b, authenticator } = await enrolled()
            const organizationId = await newOrganization(b)
            expect((await prove(b, authenticator)).status).toBe(200)
            const admin = await joined(b, organizationId, 'admin')
            const member = await joined(b, organizationId, 'member')
            const stranger = browser()
            await signIn(stranger, person())
            const asks = (who: Browser, role: string) => [
                to(who, 'update-member-role', { organizationId, memberId: member.memberId, role }),
                to(who, 'invite-member', { organizationId, email: person().email, role })
            ]
            logged.length = 0

            for (const response of [
                ...asks(member.b, 'admin'),
                ...asks(stranger, 'admin'),
                // An admin may make admins, and no owner.
                ...asks(admin.b, 'owner')
            ]) {
                const { code } = await codeOf(await response)
                expect(code).toMatch(/NOT_ALLOWED|NOT_FOUND/)
            }
            expect(logged.filter(([, message]) => message.startsWith('A step-up'))).toEqual([])
            expect(changedRoles).toEqual([])
            expect(await auth.memberRole(member.userId, organizationId)).toBe('member')
        })

        it('judges an invitation sent again by the role it keeps, whatever the request says', async () => {
            const { b, authenticator, userId } = await enrolled()
            const organizationId = await newOrganization(b)
            const [admin, member] = [person().email, person().email]
            const invite = (email: string, role: string, resend = false) =>
                to(b, 'invite-member', { organizationId, email, role, resend })
            expect((await prove(b, authenticator)).status).toBe(200)
            const sent = await answer<{ id: string; role: string }>(invite(admin, 'admin'))
            expect((await invite(member, 'member')).status).toBe(200)
            await setSession(userId, { passkeyAt: minutesAgo(6) })

            expect(await codeOf(await invite(admin, 'member', true))).toEqual(needsProof)
            expect(await codeOf(await invite(admin.toUpperCase(), 'member', true))).toEqual(needsProof)
            // Sent again, a member's invitation stays a member's.
            expect((await invite(member, 'admin', true)).status).toBe(200)

            expect((await prove(b, authenticator)).status).toBe(200)
            const again = await answer<{ id: string; role: string }>(invite(admin, 'member', true))
            expect(again).toMatchObject({ id: sent.id, role: 'admin' })
        })

        it('says when the person has no passkey to confirm with', async () => {
            const b = browser()
            await signIn(b, person())
            const organizationId = await newOrganization(b)
            const body = { organizationId, email: person().email, role: 'admin' }

            expect(await codeOf(await to(b, 'invite-member', body))).toEqual({
                status: 403,
                code: 'auth.passkey_required'
            })
            const them = await joined(b, organizationId, 'member')
            const give = { organizationId, memberId: them.memberId, role: 'admin' }
            expect(await wordsOf(await to(b, 'update-member-role', give))).toEqual({
                id: 'auth.passkey_required.role'
            })
            // With no session there is nobody to ask a proof of.
            const change = { organizationId, memberId: organizationId, role: 'admin' }
            expect((await to(browser(), 'update-member-role', change)).status).toBe(401)
        })

        it('still lowers a role on a server that takes no passkey, and gives none', async () => {
            const { b, authenticator, userId } = await enrolled()
            const organizationId = await newOrganization(b)
            expect((await prove(b, authenticator)).status).toBe(200)
            const admin = await joined(b, organizationId, 'admin')
            // No proof from before passkeys were turned off.
            await setSession(userId, { passkeyAt: minutesAgo(6) })
            const change = (role: string) =>
                withoutPasskeys(b, 'update-member-role', { organizationId, memberId: admin.memberId, role })

            expect((await change('member')).status).toBe(200)
            expect(await codeOf(await change('admin'))).toEqual({
                status: 403,
                code: 'auth.passkey_unavailable'
            })
            expect(await wordsOf(await change('admin'))).toMatchObject({
                id: 'auth.passkey_unavailable.role'
            })
            expect(await auth.memberRole(admin.userId, organizationId)).toBe('member')
        })
    })

    it('answers a role change and leave with the member row, and a removal with a wrapped member', async () => {
        const b = browser()
        await signIn(b, person())
        const organizationId = await newOrganization(b)
        const them = await joined(b, organizationId, 'member')
        await store.authDatabase.memberWrites(store.authDatabase.db).setRole(them.memberId, 'admin')

        const changed = await to(b, 'update-member-role', {
            organizationId,
            memberId: them.memberId,
            role: 'member'
        })
        expect(changed.status).toBe(200)
        expect(await changed.json()).toEqual({
            id: them.memberId,
            organizationId,
            userId: them.userId,
            role: 'member',
            createdAt: expect.any(String)
        })

        const victim = await joined(b, organizationId, 'member')
        const removed = await to(b, 'remove-member', {
            organizationId,
            memberIdOrEmail: victim.memberId
        })
        expect(removed.status).toBe(200)
        expect(await removed.json()).toEqual({
            member: {
                id: victim.memberId,
                organizationId,
                userId: victim.userId,
                role: 'member',
                createdAt: expect.any(String)
            }
        })

        const left = await to(them.b, 'leave', { organizationId })
        expect(left.status).toBe(200)
        const leftBody = (await left.json()) as Record<string, unknown>
        expect(Object.keys(leftBody).sort()).toEqual([
            'createdAt',
            'id',
            'organizationId',
            'role',
            'user',
            'userId'
        ])
        expect(leftBody).toMatchObject({
            id: them.memberId,
            organizationId,
            userId: them.userId,
            role: 'member',
            createdAt: expect.any(String),
            user: { id: them.userId, email: expect.any(String), name: expect.any(String) }
        })
    })

    describe('a request a page sends for someone who is no longer the one signed in', () => {
        const changed = { status: 409, code: 'auth.session_changed' }
        /** As a page opened for `viewer` sends it, whoever the cookie is by now. */
        const sentFor = (viewer: string, body: unknown): RequestInit => {
            const init = json(body)

            return { ...init, headers: { ...(init.headers as object), 'x-grant-viewer': viewer } }
        }
        const activeOf = async (b: Browser) => (await sessionOf(b))?.session.activeOrganizationId

        /**
         * A browser where a page was opened for one owner, and another owner signed in since. The
         * organization has a third member, and the second owner has a second organization.
         */
        async function takenOver() {
            const [first, second] = [person(), person()]
            const shared = browser()
            await signIn(shared, first)
            const organizationId = await newOrganization(shared)
            const theirs = browser()
            await signIn(theirs, second)
            const invited = to(shared, 'invite-member', {
                organizationId,
                email: second.email,
                role: 'member'
            })
            const { id: invitationId } = await answer<{ id: string }>(invited)
            const accepted = to(theirs, 'accept-invitation', { invitationId })
            const secondMemberId = (await answer<{ member: { id: string } }>(accepted)).member.id
            await store.authDatabase.memberWrites(store.authDatabase.db).setRole(secondMemberId, 'owner')
            const third = await joined(shared, organizationId, 'member')
            const otherId = await newOrganization(theirs)
            const viewer = (await sessionOf(shared))?.user.id as string

            await signIn(shared, second)
            expect(await activeOf(shared)).not.toBe(otherId)
            const now = (await sessionOf(shared))?.user.id as string
            expect(now).not.toBe(viewer)

            return { b: shared, organizationId, otherId, viewer, now, third }
        }

        it('is refused for every write of the organization and for signing out, with nothing done', async () => {
            const { b, organizationId, otherId, viewer, third } = await takenOver()
            const before = await rowsOf(organizationId)
            const active = await activeOf(b)
            removedMembers.length = 0
            changedRoles.length = 0
            const writes: Array<[string, unknown]> = [
                ['organization/leave', { organizationId }],
                ['organization/remove-member', { organizationId, memberIdOrEmail: third.memberId }],
                [
                    'organization/update-member-role',
                    { organizationId, memberId: third.memberId, role: 'admin' }
                ],
                ['organization/set-active', { organizationId: otherId }],
                ['organization/update', { organizationId, data: { name: 'Renamed' } }],
                ['sign-out', {}]
            ]

            for (const [path, body] of writes) {
                const response = await b.fetch(`${APP}/api/auth/${path}`, sentFor(viewer, body))
                expect({ path, ...(await codeOf(response)) }).toEqual({ path, ...changed })
            }

            expect(await rowsOf(organizationId)).toEqual(before)
            expect(removedMembers).toEqual([])
            expect(changedRoles).toEqual([])
            // Still signed in, and still working where they were.
            expect(await activeOf(b)).toBe(active)
        })

        it('goes on as before when it names who is signed in, or nobody', async () => {
            const { b, organizationId, otherId, now, third } = await takenOver()
            const url = `${APP}/api/auth/organization`

            const role = { organizationId, memberId: third.memberId, role: 'member' }
            expect((await b.fetch(`${url}/update-member-role`, sentFor(now, role))).status).toBe(200)
            expect((await b.fetch(`${url}/set-active`, json({ organizationId: otherId }))).status).toBe(200)
            expect(await activeOf(b)).toBe(otherId)
            expect((await b.fetch(`${url}/leave`, sentFor(now, { organizationId }))).status).toBe(200)
            expect((await rowsOf(organizationId)).map((member) => member.userId)).not.toContain(now)
            expect((await b.fetch(`${APP}/api/auth/sign-out`, sentFor(now, {}))).status).toBe(200)
            expect(await sessionOf(b)).toBeNull()
        })

        it('leaves a request with no session to the route', async () => {
            const b = browser()
            const url = `${APP}/api/auth`
            const sent = sentFor('someone', { organizationId: sequential.next() })

            expect((await b.fetch(`${url}/organization/leave`, sent)).status).toBe(401)
            expect((await b.fetch(`${url}/sign-out`, sentFor('someone', {}))).status).toBe(200)
        })
    })

    describe('an organization keeps an owner, and a member’s project roles go with them (12 §11.1)', () => {
        const postgresOnly = it.runIf(name === 'postgres')
        const pool = () => (store.authDatabase.db as { $client: Pool }).$client
        const onlyOwner = 'YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER'
        const noOwnerLeft = 'YOU_CANNOT_LEAVE_THE_ORGANIZATION_WITHOUT_AN_OWNER'

        const insert = async (table: string, values: object) => {
            const { db, schema, provider } = store.authDatabase as any
            const query = db.insert(schema[table]).values(values)
            await (provider === 'pg' ? query : query.run())
        }
        /** A member written straight to the database: nobody signs in as them. */
        async function seated(organizationId: string, role: string) {
            const [userId, id] = [sequential.next(), sequential.next()]
            const now = fixed.now()
            const email = `${userId}@acme.test`
            await insert('auth_user', { id: userId, name: 'Seated', email, createdAt: now, updatedAt: now })
            await insert('auth_member', { id, organizationId, userId, role, createdAt: now })
            return { id, userId }
        }

        /** An organization with two owners, each signed in. */
        async function twoOwners() {
            const first = browser()
            await signIn(first, person())
            const organizationId = await newOrganization(first)
            const second = await joined(first, organizationId, 'member')
            await store.authDatabase.memberWrites(store.authDatabase.db).setRole(second.memberId, 'owner')
            const firstId = (await sessionOf(first))?.user.id as string
            const members = await rowsOf(organizationId)
            const firstMemberId = members.find((member) => member.userId === firstId)?.id as string

            return {
                organizationId,
                first: { b: first, userId: firstId, memberId: firstMemberId },
                second
            }
        }

        const owners = async (organizationId: string) =>
            (await rowsOf(organizationId)).filter((member) => member.role.split(',').includes('owner')).length

        /**
         * Both requests at once. On Postgres the organization is held until each has passed the library's
         * own count of owners and waits to write, the order in which it let both through.
         */
        async function together(
            organizationId: string,
            requests: () => [Promise<Response>, Promise<Response>]
        ) {
            if (name !== 'postgres') return Promise.all(requests())

            const holder = await pool().connect()
            try {
                await holder.query('BEGIN')
                await holder.query('SELECT id FROM auth_organization WHERE id = $1 FOR NO KEY UPDATE', [
                    organizationId
                ])
                const sent = requests()
                await vi.waitFor(
                    async () => {
                        const { rows } = await pool().query(
                            "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"
                        )
                        expect(rows[0].waiting).toBe(2)
                    },
                    { timeout: 10_000, interval: 10 }
                )
                await holder.query('COMMIT')
                return await Promise.all(sent)
            } finally {
                // Nothing to roll back once committed; a failed wait must not keep the lock.
                await holder.query('ROLLBACK')
                holder.release()
            }
        }

        const outcomes = async (responses: Response[]) =>
            (await Promise.all(responses.map(codeOf)))
                .map(({ status, code }) => (status === 200 ? '200' : `${status} ${code}`))
                .sort()

        it('names the refusal of the last owner, who may neither leave nor step down', async () => {
            const b = browser()
            await signIn(b, person())
            const organizationId = await newOrganization(b)
            const userId = (await sessionOf(b))?.user.id
            const memberId = (await rowsOf(organizationId)).find((member) => member.userId === userId)?.id

            const leaving = await to(b, 'leave', { organizationId })
            expect(await codeOf(leaving.clone())).toEqual({ status: 400, code: onlyOwner })
            expect(await wordsOf(leaving)).toEqual({ id: 'auth.last_owner.leave' })

            const stepping = await to(b, 'update-member-role', { organizationId, memberId, role: 'member' })
            expect(await codeOf(stepping.clone())).toEqual({ status: 400, code: noOwnerLeft })
            expect(await wordsOf(stepping)).toEqual({ id: 'auth.last_owner.role' })
        })

        it('lets one of two owners who leave at once go, and tells the other why not', async () => {
            const { organizationId, first, second } = await twoOwners()

            const responses = await together(organizationId, () => [
                to(first.b, 'leave', { organizationId }),
                to(second.b, 'leave', { organizationId })
            ])

            expect(await outcomes(responses)).toEqual(['200', `400 ${onlyOwner}`])
            expect(await owners(organizationId)).toBe(1)
            // Only the one whose row went is recorded: the refusal wrote nothing to tell of.
            expect(removedMembers).toHaveLength(1)
            expect(removedMembers[0]).toMatchObject({
                userId: removedMembers[0]?.actor,
                role: 'owner'
            })
        })

        it('lowers one of two owners who lower each other at once', async () => {
            const { organizationId, first, second } = await twoOwners()
            const lower = (by: Browser, memberId: string) =>
                to(by, 'update-member-role', { organizationId, memberId, role: 'member' })

            const responses = await together(organizationId, () => [
                lower(first.b, second.memberId),
                lower(second.b, first.memberId)
            ])

            // Where the two are not held together, the one lowered before it asks is refused by the library.
            const refused = name === 'postgres' ? `^400 ${noOwnerLeft}$` : '^40[03] '
            expect(await outcomes(responses)).toEqual(['200', expect.stringMatching(refused)])
            expect(await owners(organizationId)).toBe(1)
            // The refused lower wrote nothing, so only the one that landed has a row.
            expect(changedRoles).toHaveLength(1)
            expect(changedRoles[0]).toMatchObject({ before: 'owner', after: 'member' })
        })

        it('records the role it replaced, and nothing for the role already held', async () => {
            const { organizationId, first, second } = await twoOwners()
            const change = (role: string) =>
                to(first.b, 'update-member-role', { organizationId, memberId: second.memberId, role })

            expect((await change('member')).status).toBe(200)
            expect(changedRoles).toEqual([
                {
                    organizationId,
                    userId: second.userId,
                    before: 'owner',
                    after: 'member',
                    actor: first.userId,
                    ip: CLIENT,
                    userAgent: null
                }
            ])

            // Setting the role they already hold writes the row again, and is no change to record.
            expect((await change('member')).status).toBe(200)
            expect(changedRoles).toHaveLength(1)

            // Giving it back needs a passkey, and no proof was ever made: a refusal records nothing.
            expect((await change('owner')).status).toBe(403)
            expect(changedRoles).toHaveLength(1)
        })

        it('takes a member’s project roles with them, removed or gone on their own', async () => {
            const b = browser()
            await signIn(b, person())
            const organizationId = await newOrganization(b)
            const projectId = sequential.next()
            const rolesOf = (userId: string) =>
                store.projectRolesOf({ orgId: organizationId }, projectId, userId, fixed.now())
            const admin = async () => {
                const them = await joined(b, organizationId, 'member')
                await store.setProjectRoles(
                    { orgId: organizationId },
                    {
                        projectId,
                        userId: them.userId,
                        roles: ['project_admin'],
                        expiresAt: null,
                        ids: [sequential.next()],
                        by: them.userId,
                        now: fixed.now(),
                        onlyMember: true
                    }
                )
                expect(await rolesOf(them.userId)).toEqual(['project_admin'])
                return them
            }
            const [removed, leaving] = [await admin(), await admin()]

            const remove = { organizationId, memberIdOrEmail: removed.memberId }
            expect((await to(b, 'remove-member', remove)).status).toBe(200)
            expect((await to(leaving.b, 'leave', { organizationId })).status).toBe(200)

            expect(await rolesOf(removed.userId)).toEqual([])
            expect(await rolesOf(leaving.userId)).toEqual([])
            const owner = (await sessionOf(b))?.user.id
            expect(rolesTaken.filter((taken) => taken.projectId === projectId)).toEqual([
                {
                    organizationId,
                    userId: removed.userId,
                    projectId,
                    roles: ['project_admin'],
                    actor: owner,
                    ip: CLIENT,
                    userAgent: null
                },
                {
                    organizationId,
                    userId: leaving.userId,
                    projectId,
                    roles: ['project_admin'],
                    actor: leaving.userId,
                    ip: CLIENT,
                    userAgent: null
                }
            ])
            expect(removedMembers).toEqual([
                {
                    organizationId,
                    userId: removed.userId,
                    role: 'member',
                    actor: owner,
                    ip: CLIENT,
                    userAgent: null
                },
                {
                    organizationId,
                    userId: leaving.userId,
                    role: 'member',
                    actor: leaving.userId,
                    ip: CLIENT,
                    userAgent: null
                }
            ])
        })

        it('keeps the caller of a removal, with the user agent cut to 256', async () => {
            const owner = browser()
            await signIn(owner, person())
            const organizationId = await newOrganization(owner)
            const them = await joined(owner, organizationId, 'member')
            const agent = 'x'.repeat(300)

            const response = await owner.fetch(`${APP}/api/auth/organization/remove-member`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'user-agent': agent },
                body: JSON.stringify({ organizationId, memberIdOrEmail: them.memberId })
            })

            expect(response.status).toBe(200)
            expect(removedMembers).toEqual([
                {
                    organizationId,
                    userId: them.userId,
                    role: 'member',
                    actor: (await sessionOf(owner))?.user.id,
                    ip: CLIENT,
                    userAgent: agent.slice(0, 256)
                }
            ])
        })

        it('gives a person who accepts an invitation none of the roles left from before', async () => {
            const b = browser()
            await signIn(b, person())
            const organizationId = await newOrganization(b)
            const [who, theirs, projectId] = [person(), browser(), sequential.next()]
            await signIn(theirs, who)
            const userId = (await sessionOf(theirs))?.user.id as string
            // A binding as a removal made before roles went with the member left it.
            await store.setProjectRoles(
                { orgId: organizationId },
                {
                    projectId,
                    userId,
                    roles: ['project_admin'],
                    expiresAt: null,
                    ids: [sequential.next()],
                    by: userId,
                    now: fixed.now()
                }
            )

            const sent = to(b, 'invite-member', { organizationId, email: who.email, role: 'member' })
            const { id: invitationId } = await answer<{ id: string }>(sent)
            expect((await to(theirs, 'accept-invitation', { invitationId })).status).toBe(200)

            expect(await auth.memberRole(userId, organizationId)).toBe('member')
            const scope = { orgId: organizationId }
            expect(await store.projectRolesOf(scope, projectId, userId, fixed.now())).toEqual([])
            expect(rolesTaken).toContainEqual({
                organizationId,
                userId,
                projectId,
                roles: ['project_admin'],
                actor: null,
                ip: null,
                userAgent: null
            })
        })

        it('closes the library’s lists of members and its routes for invitations', async () => {
            const b = browser()
            await signIn(b, person())
            const organizationId = await newOrganization(b)
            const reads = [
                'get-full-organization',
                'list-members',
                'list-invitations',
                'get-invitation',
                'list-user-invitations'
            ]
            const writes = ['invite-member', 'accept-invitation', 'reject-invitation', 'cancel-invitation']

            for (const path of reads) {
                const url = `${APP}/api/auth/organization/${path}?organizationId=${organizationId}`
                expect([path, (await b.fetch(url)).status]).toEqual([path, 404])
            }
            for (const path of writes) {
                const url = `${APP}/api/auth/organization/${path}`
                const response = await b.fetch(url, json({ organizationId, invitationId: organizationId }))
                expect([path, response.status]).toEqual([path, 404])
            }
        })

        it('counts an owner beyond the first hundred members, which the library reads unless told', async () => {
            const b = browser()
            await signIn(b, person())
            const organizationId = await newOrganization(b)
            for (let index = 0; index < 100; index++) await seated(organizationId, 'member')
            await seated(organizationId, 'owner')

            expect((await to(b, 'leave', { organizationId })).status).toBe(200)
        })

        it('counts every pending invitation against a limit above a hundred', async () => {
            const b = browser()
            await signIn(b, person())
            const organizationId = await newOrganization(b)
            const inviterId = (await sessionOf(b))?.user.id as string
            const limited = createAuth({
                database: store.authDatabase,
                baseURL: APP,
                secret: SECRET,
                limits: { pendingInvitations: 101 },
                rateLimit: false,
                log: () => {}
            })
            for (let index = 0; index < 101; index++) {
                await insert('auth_invitation', {
                    id: sequential.next(),
                    organizationId,
                    email: `${index}-${organizationId}@acme.test`,
                    role: 'member',
                    status: 'pending',
                    expiresAt: new Date('2999-01-01'),
                    createdAt: fixed.now(),
                    inviterId
                })
            }
            const body = { organizationId, email: person().email, role: 'member' }

            const response = await invitationCall(limited, b, 'invite-member', body)

            expect((await codeOf(response)).code).toBe('INVITATION_LIMIT_REACHED')
        })

        /** An organization, and what it takes to invite someone to it who has signed in to take it. */
        async function inviting(server: Auth = auth) {
            const b = browser()
            await signIn(b, person())
            const organizationId = await newOrganization(b)
            const by = (await sessionOf(b))?.user.id as string
            const headers = cookieHeader(b)
            const writes = store.authDatabase.memberWrites(store.authDatabase.db)
            const [sender] = await rowsOf(organizationId)
            const invite = (email: string, role: 'owner' | 'admin' | 'member' = 'member') =>
                server.invitations.invite(headers, { organizationId, email, role }, by)
            /** A row written straight in, for what no invite makes. */
            const written = async (email: string, role = 'member', expiresAt = new Date('2999-01-01')) => {
                const id = sequential.next()
                const row = { id, organizationId, email, role, status: 'pending', expiresAt, inviterId: by }
                await insert('auth_invitation', { ...row, createdAt: fixed.now() })
                return id
            }
            const status = async (id: string) => (await server.invitations.find(id))?.status
            /** `who`, signed in, with the invitation `id`; one made now where none is named. */
            const invitee = async (id?: string, who = person()) => {
                const link = id ?? ((await invite(who.email)) as Invitation).id
                const theirs = browser()
                await signIn(theirs, who)
                const userId = (await sessionOf(theirs))?.user.id as string
                const invitation = { id: link, organizationId, email: who.email }

                return {
                    id: link,
                    invitation,
                    userId,
                    headers: cookieHeader(theirs),
                    takes: () => server.invitations.accept(cookieHeader(theirs), invitation, userId),
                    withdraws: () => server.invitations.withdraw(organizationId, link),
                    status: () => status(link),
                    isMember: async () => (await auth.memberRole(userId, organizationId)) !== null
                }
            }
            /** Lets the sender be lowered, or go: another owner stays. */
            const second = () => seated(organizationId, 'owner')

            return { organizationId, by, headers, sender, writes, invite, written, status, invitee, second }
        }

        /** Which of the two won, having checked that the other changed nothing. */
        async function winner(withdrawn: unknown, taken: unknown, invitee: { isMember(): Promise<boolean> }) {
            const outcome = (taken as Accepted).outcome
            expect([withdrawn, outcome, await invitee.isMember()]).toEqual(
                withdrawn ? [true, 'gone', false] : [false, 'joined', true]
            )
            return withdrawn ? 'withdrawn' : 'accepted'
        }

        it('lets exactly one of withdrawing and accepting an invitation win', async () => {
            const { invitee } = await inviting()
            const won: string[] = []

            // Withdrawn at once, then ever later after the accept began, the last time long after it ended.
            for (const delay of [0, 1, 2, 4, 8, 16, 32, 1000]) {
                const who = await invitee()
                const taking = who.takes()
                if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
                const [withdrawn, taken] = await Promise.all([who.withdraws(), taking])

                won.push(await winner(withdrawn, taken, who))
            }

            expect(new Set(won)).toEqual(new Set(['withdrawn', 'accepted']))
        })

        // Each waits on the invitation's row, held from outside, in the order given: both have read it as
        // pending before either writes.
        postgresOnly('gives the invitation to whichever writes it first', async () => {
            const { invitee } = await inviting()
            const waiting = (count: number) =>
                vi.waitFor(async () => {
                    const { rows } = await pool().query(
                        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()"
                    )
                    expect(rows[0].n).toBe(count)
                })

            for (const first of ['withdrawn', 'accepted']) {
                const who = await invitee()
                const held = await pool().connect()
                await held.query('BEGIN')
                await held.query('SELECT 1 FROM auth_invitation WHERE id = $1 FOR UPDATE', [who.id])
                const calls: Array<Promise<unknown>> = []
                const inOrder = [who.withdraws, who.takes]
                if (first === 'accepted') inOrder.reverse()
                try {
                    for (const call of inOrder) {
                        calls.push(call())
                        await waiting(calls.length)
                    }
                } finally {
                    await held.query('COMMIT')
                    held.release()
                }
                const answers = await Promise.all(calls)
                if (first === 'accepted') answers.reverse()

                expect(await winner(answers[0], answers[1], who)).toBe(first)
            }
        })

        it('closes an invitation once its person is a member, whatever failed after', async () => {
            const { invitee, organizationId, writes } = await inviting()
            const who = await invitee()
            const run = async (sql: string) => {
                if (name === 'postgres') await pool().query(sql)
                else (store.authDatabase.db as any).$client.exec(sql)
            }
            // What comes after the member is added: making the organization the one they work in.
            const on = 'BEFORE UPDATE OF active_organization_id ON auth_session'
            await run(
                name === 'postgres'
                    ? `CREATE FUNCTION fail_activation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE 'down'; END $$;
                       CREATE TRIGGER fail_activation ${on} FOR EACH ROW EXECUTE FUNCTION fail_activation()`
                    : `CREATE TRIGGER fail_activation ${on} BEGIN SELECT RAISE(ABORT, 'down'); END`
            )
            logged.length = 0
            const taken = await who.takes().catch((error: unknown) => error)
            await run(
                name === 'postgres'
                    ? 'DROP TRIGGER fail_activation ON auth_session; DROP FUNCTION fail_activation()'
                    : 'DROP TRIGGER fail_activation'
            )

            if (name === 'postgres') {
                // One transaction there: nobody joined, the failure is told, and the link is as it was.
                expect(taken).toBeInstanceOf(Error)
                expect([await who.isMember(), await who.status()]).toEqual([false, 'pending'])
                return
            }
            expect(taken).toEqual({ outcome: 'joined', headers: new Headers() })
            expect([await who.isMember(), await who.status()]).toEqual([true, 'accepted'])
            expect(logged).toContainEqual(['error', 'An invitation was taken, and what came after failed'])
            // Removed, they do not come back by the same link.
            const member = (await rowsOf(organizationId)).find(({ userId }) => userId === who.userId)
            await writes.remove(member?.id as string, new Date())
            expect(await who.takes()).toEqual({ outcome: 'gone' })
        })

        it('closes every invitation an address had, however they are taken', async () => {
            const { invitee, written, status, organizationId } = await inviting()
            const user = person()
            const first = await invitee(undefined, user)
            const other = await written(user.email)

            expect((await first.takes()).outcome).toBe('joined')
            expect([await first.status(), await status(other)]).toEqual(['accepted', 'canceled'])
            const late = await written(user.email)
            const later = await written(user.email)
            const taken = await auth.invitations.accept(
                first.headers,
                { ...first.invitation, id: late },
                first.userId
            )
            // Both, so that a removal does not let the other back in.
            expect([taken.outcome, await status(late), await status(later)]).toEqual([
                'member',
                'canceled',
                'canceled'
            ])

            // Two taken at once: one makes the member, and neither stays open.
            const next = person()
            const one = await invitee(undefined, next)
            const two = await written(next.email)
            const both = await Promise.all([
                one.takes(),
                auth.invitations.accept(one.headers, { ...one.invitation, id: two }, one.userId)
            ])

            expect(both.map(({ outcome }) => outcome).sort()).toEqual(['joined', 'member'])
            expect([await one.status(), await status(two)]).not.toContain('pending')
            expect((await rowsOf(organizationId)).filter(({ userId }) => userId === one.userId)).toHaveLength(
                1
            )
        })

        it('says why an invitation was not taken, and changes nothing', async () => {
            const { invitee } = await inviting()
            const who = await invitee()
            const stranger = browser()
            await signIn(stranger, person())
            const strangerId = (await sessionOf(stranger))?.user.id as string
            const full = createAuth({
                database: store.authDatabase,
                baseURL: APP,
                secret: SECRET,
                limits: { membersPerOrganization: 1 },
                rateLimit: false,
                log: () => {}
            })
            const { invitation, headers, userId } = who
            const cases = [
                ['signed_out', auth.invitations.accept(new Headers(), invitation, userId)],
                ['other_address', auth.invitations.accept(cookieHeader(stranger), invitation, strangerId)],
                ['full', full.invitations.accept(headers, invitation, userId)],
                ['gone', auth.invitations.accept(headers, { ...invitation, id: 'nothing' }, userId)]
            ] as const

            for (const [outcome, taken] of cases) expect(await taken).toEqual({ outcome })

            expect([await who.isMember(), await who.status()]).toEqual([false, 'pending'])
        })

        it('takes an invitation only while whoever sent it can still give its role', async () => {
            const { organizationId, sender, writes, written, invitee, second } = await inviting()
            const member = await invitee()
            const owner = person()
            const owning = await invitee(await written(owner.email, 'owner'), owner)
            const usable = async () =>
                (await auth.invitations.pending(organizationId)).map((each) => [each.id, each.usable])
            await second()

            // An admin gives no owner's role.
            await writes.setRole(sender?.id as string, 'admin')
            expect(await usable()).toEqual(
                expect.arrayContaining([
                    [member.id, true],
                    [owning.id, false]
                ])
            )
            expect(await owning.takes()).toEqual({ outcome: 'gone' })
            await writes.setRole(sender?.id as string, 'member')
            expect((await usable()).map(([, each]) => each)).toEqual([false, false])
            expect(await member.takes()).toEqual({ outcome: 'gone' })
            await writes.remove(sender?.id as string, new Date())
            expect(await member.takes()).toEqual({ outcome: 'gone' })
            expect([await member.isMember(), await owning.isMember()]).toEqual([false, false])
        })

        it('gives way from a dead invitation to a new one, at the limit from all of them', async () => {
            const limited = createAuth({
                database: store.authDatabase,
                baseURL: APP,
                secret: SECRET,
                limits: { pendingInvitations: 3 },
                rateLimit: false,
                log: () => {}
            })
            const { sender, writes, invite, written, status, second } = await inviting(limited)
            const [x, y] = [person().email, person().email]
            const dead = [await written(x, 'owner'), await written(y, 'owner')]
            await second()
            await writes.setRole(sender?.id as string, 'admin')
            const statuses = () => Promise.all(dead.map(status))

            // Below the limit, the dead one of the same address alone.
            expect(await invite(x.toUpperCase())).toMatchObject({ email: x })
            expect(await statuses()).toEqual(['canceled', 'pending'])
            expect(await invite(person().email)).toHaveProperty('id')
            // At the limit, every dead one goes.
            expect(await invite(person().email)).toHaveProperty('id')
            expect(await statuses()).toEqual(['canceled', 'canceled'])
            expect(await invite(person().email)).toMatchObject({
                refused: { code: 'INVITATION_LIMIT_REACHED' }
            })
        })

        it('invites only for who may give the role, before it reads or withdraws anything', async () => {
            const { organizationId, headers, sender, writes, written, status, second } = await inviting()
            const email = person().email
            const dead = await written(email, 'owner')
            await second()
            await writes.setRole(sender?.id as string, 'member')
            const invite = (organization: string) =>
                auth.invitations.invite(
                    headers,
                    { organizationId: organization, email, role: 'member' },
                    sender?.userId as string
                )

            for (const refused of [await invite(organizationId), await invite('nothing')]) {
                expect(refused).toMatchObject({ refused: { status: 403 } })
            }
            expect(await status(dead)).toBe('pending')
        })

        it('lists, counts and withdraws only the invitations that have not expired, of its organization', async () => {
            const limited = createAuth({
                database: store.authDatabase,
                baseURL: APP,
                secret: SECRET,
                limits: { pendingInvitations: 1 },
                rateLimit: false,
                log: () => {}
            })
            const { organizationId, invite, written } = await inviting(limited)
            const expired = await written(person().email, 'member', new Date('2000-01-01'))
            const email = person().email

            expect(await limited.invitations.pending(organizationId)).toEqual([])
            await invite(email)

            expect(await limited.invitations.pending(organizationId)).toEqual([
                expect.objectContaining({
                    email,
                    usable: true,
                    inviterName: expect.stringContaining('User ')
                })
            ])
            const [open] = await limited.invitations.pending(organizationId)
            const elsewhere = await inviting()
            expect([
                await auth.invitations.withdraw(organizationId, expired),
                await auth.invitations.withdraw(elsewhere.organizationId, open?.id as string),
                await auth.invitations.withdraw(organizationId, open?.id as string)
            ]).toEqual([false, false, true])
        })

        it('keeps an invitation for 7 days', async () => {
            // The library reads the system's time itself.
            vi.useFakeTimers({ toFake: ['Date'], now: new Date() })
            try {
                const { invite } = await inviting()
                const made = (await invite(person().email)) as Invitation

                expect(made.expiresAt.getTime() - Date.now()).toBe(7 * 86_400_000)
            } finally {
                vi.useRealTimers()
            }
        })

        // The guard writes in the transaction the library opened, on its connection: one of its own would
        // wait for a second from the pool, and ten removals at once would wait for each other for ever.
        postgresOnly('removes more members at once than the pool has connections', async () => {
            const b = browser()
            await signIn(b, person())
            const organizationId = await newOrganization(b)
            const members: string[] = []
            for (let index = 0; index < 25; index++) {
                members.push((await seated(organizationId, 'member')).id)
            }

            const responses = await Promise.all(
                members.map((memberIdOrEmail) => to(b, 'remove-member', { organizationId, memberIdOrEmail }))
            )

            expect(responses.map((response) => response.status)).toEqual(members.map(() => 200))
        })

        postgresOnly('removes nobody where the rest of the removal fails', async () => {
            const b = browser()
            await signIn(b, person())
            const organizationId = await newOrganization(b)
            const them = await joined(b, organizationId, 'member')
            const { id: teamId } = await answer<{ id: string }>(
                to(b, 'create-team', { organizationId, name: 'Approvers' })
            )
            expect((await to(b, 'add-team-member', { teamId, userId: them.userId })).status).toBe(200)
            await pool().query(`CREATE FUNCTION refuse_delete() RETURNS trigger LANGUAGE plpgsql
                AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$`)
            await pool().query(`CREATE TRIGGER refuse_delete BEFORE DELETE ON auth_team_member
                FOR EACH ROW EXECUTE FUNCTION refuse_delete()`)
            try {
                const remove = { organizationId, memberIdOrEmail: them.memberId }
                await expect(to(b, 'remove-member', remove)).rejects.toThrow()

                expect(await auth.memberRole(them.userId, organizationId)).toBe('member')
            } finally {
                await pool().query('DROP FUNCTION refuse_delete CASCADE')
            }
        })
    })

    // Slow by nature: 21 people sign in and enrol before the limit is tried, over a hundred requests with
    // real signatures, one after another. A busy CI runner has needed more than the default 5 s for it.
    it('lets twenty people behind one address confirm with a passkey, and stops a twenty-first', async () => {
        const limited = createAuth({
            database: store.authDatabase,
            baseURL: APP,
            secret: SECRET,
            oidc: [
                {
                    id: 'corp',
                    discoveryUrl: idp.discoveryUrl,
                    clientId: idp.clientId,
                    clientSecret: idp.clientSecret
                }
            ],
            log: () => {}
        })
        const office = name === 'sqlite' ? '203.0.113.50' : '192.0.2.50'
        // Signed in and enrolled on the instance with no limit, then behind the one address.
        let server = auth
        let address = CLIENT
        const people: Array<{ b: Browser; authenticator: SoftwareAuthenticator }> = []
        for (let count = 0; count < 21; count++) {
            const authenticator = createAuthenticator()
            const b = new Browser(
                { [APP]: (request) => server.handler(request, address), [idp.issuer]: idp.handle },
                APP
            )
            await signIn(b, person())
            const options = (await (
                await b.fetch(`${APP}/api/auth/passkey/generate-register-options`)
            ).json()) as RegisterOptions
            const response = await authenticator.register(options, APP)
            await b.fetch(`${APP}/api/auth/passkey/verify-registration`, json({ response }))
            people.push({ b, authenticator })
        }
        server = limited
        address = office

        /** The statuses of both requests of one confirmation. */
        async function confirm({ b, authenticator }: (typeof people)[number]): Promise<number[]> {
            const asked = await b.fetch(`${APP}/api/auth/passkey/generate-authenticate-options`)
            if (!asked.ok) return [asked.status]
            const options = (await asked.json()) as Parameters<SoftwareAuthenticator['authenticate']>[0]
            const response = await authenticator.authenticate(options, APP)
            const taken = await b.fetch(`${APP}/api/auth/passkey/verify-authentication`, json({ response }))

            return [asked.status, taken.status]
        }

        const [last, ...twenty] = people as [(typeof people)[number], ...typeof people]
        expect(await Promise.all(twenty.map(confirm))).toEqual(Array(20).fill([200, 200]))
        expect(await confirm(last)).toEqual([429])

        // Sign-in with a provider keeps the limit it had.
        const provider = []
        for (let attempt = 0; attempt < 4; attempt++) {
            const request = new Request(`${APP}/api/auth/sign-in/social`, {
                ...json({ provider: 'corp', callbackURL: '/' }),
                headers: { 'content-type': 'application/json', origin: APP }
            })
            provider.push((await limited.handler(request, office)).status)
        }
        expect(provider).toEqual([200, 200, 200, 429])
    }, 30_000)

    it('writes only the fixed text to the console when it is given no logger', async () => {
        const b = browser()
        await signIn(b, person())
        const dir = mkdtempSync(join(tmpdir(), 'grant-auth-broken-'))
        const broken = openSqlite(join(dir, 'grant.db'))
        const { $client } = broken.authDatabase.db as { $client: { prepare(sql: string): unknown } }
        $client.prepare = () => {
            throw new Error('bound-secret')
        }
        const spies = (['error', 'warn', 'log', 'info', 'debug'] as const).map((name) =>
            vi.spyOn(console, name).mockImplementation(() => {})
        )

        try {
            const plain = createAuth({ database: broken.authDatabase, baseURL: APP, secret: SECRET })
            const send = (path: string, init: RequestInit) =>
                plain.handler(new Request(`${APP}/api/auth${path}`, init), '203.0.113.77')

            await send('/sign-out', {
                method: 'POST',
                headers: { origin: 'https://bound-secret.test', cookie: 'a=b' }
            })
            await expect(send('/get-session', { headers: cookieHeader(b) })).rejects.toThrow()
            await expect(send('/passkey/generate-authenticate-options', {})).rejects.toThrow()

            const [errors, ...others] = spies.map((spy) => spy.mock.calls)
            expect(others).toEqual([[], [], [], []])
            expect(errors).toEqual([
                [`Invalid origin: requests must come from ${APP}, the origin of GRANT_BASE_URL`],
                ['INTERNAL_SERVER_ERROR'],
                ['Could not check the session age, so the request was refused']
            ])
        } finally {
            for (const spy of spies) spy.mockRestore()
            await broken.close()
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('refuses the request and logs it rather than skipping the session-age check when the database fails', async () => {
        const b = browser()
        await signIn(b, person())
        const dir = mkdtempSync(join(tmpdir(), 'grant-auth-down-'))
        const down = openSqlite(join(dir, 'grant.db'))
        const errors: string[] = []
        const broken = createAuth({
            database: down.authDatabase,
            baseURL: APP,
            secret: SECRET,
            rateLimit: false,
            log: (level, message) => {
                if (level === 'error') errors.push(message)
            }
        })
        await down.close()

        // A correctly signed cookie, so the lookup reaches the (closed) database.
        const outcome = await broken
            .handler(new Request(`${APP}/api/auth/get-session`, { headers: cookieHeader(b) }), CLIENT)
            .then((response) => response.status)
            .catch(() => 'threw')

        expect(outcome).not.toBe(200)
        expect(errors.some((message) => message.includes('Could not check the session age'))).toBe(true)
        rmSync(dir, { recursive: true, force: true })
    })
})
