// SPDX-License-Identifier: Apache-2.0
// Invitations over HTTP (12 §11.2), on the real app with the real sign-in library over SQLite and a fake
// identity provider. Postgres, and withdrawing at the moment of accepting, are in the auth package's tests.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type AuthConfig, createAuth, createSetupTokens } from '@grantgate/auth'
import { openSqlite, type Store } from '@grantgate/db'
import { untold } from '@grantgate/words/testing'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Browser } from '../../../packages/auth/src/browser.fixtures.ts'
import { createFakeIdp, type FakeIdp, type IdpUser } from '../../../packages/auth/src/fake-idp.fixtures.ts'
import { ids } from '../../../packages/db/src/time.fixtures.ts'
import { createInvitationTokens } from './invitation-token.ts'
import { type InvitationEvent, otherRefusal } from './invitations.ts'
import { createDescribedApp as createApp } from './openapi.fixtures.ts'

const BASE = 'https://grant.test'
const AUTH = `${BASE}/api/auth`
const API = `${BASE}/api/v1`
const START = new Date('2026-12-07T09:00:00.000Z')
const EXPIRES = '2026-12-14T09:00:00.000Z'
const tokens = createInvitationTokens([Buffer.alloc(32, 7).toString('base64')])
/** The system's time, which each test pins: the sign-in library reads it itself. */
const clock = { now: () => new Date() }

let idp: FakeIdp
let dir: string
let store: Store
let app: ReturnType<typeof createApp>
let events: InvitationEvent[]
let taken: Array<{
    organizationId: string
    userId: string
    projectId: string
    roles: readonly string[]
    actor: string | null
    ip: string | null
    userAgent: string | null
}>
let address: string
let people = 0

function build(
    limits?: AuthConfig['limits'],
    routes = clock,
    over: Partial<ReturnType<typeof createAuth>> = {}
) {
    const auth = createAuth({
        database: store.authDatabase,
        baseURL: BASE,
        secret: 'test-secret-that-is-long-enough-for-better-auth',
        oidc: [
            {
                id: 'oidc',
                discoveryUrl: idp.discoveryUrl,
                clientId: idp.clientId,
                clientSecret: idp.clientSecret
            }
        ],
        canCreateOrganization: () => true,
        rateLimit: false,
        limits,
        ids,
        clock,
        log: () => {},
        onRolesTaken: (each) => taken.push(each)
    })

    return createApp({
        version: 'test',
        baseUrl: BASE,
        identity: {
            auth: { ...auth, ...over },
            setup: { setup: store, tokens: createSetupTokens(), clock, ids },
            providers: [],
            passkey: true,
            clientIp: () => address,
            invitations: { tokens, clock: routes, onEvent: (event) => events.push(event) }
        }
    })
}

beforeAll(async () => {
    idp = await createFakeIdp()
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) =>
        idp.handle(new Request(input, init))
    )
})

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: START })
    dir = mkdtempSync(join(tmpdir(), 'grant-invitations-'))
    store = openSqlite(join(dir, 'grant.db'))
    events = []
    taken = []
    address = '198.51.100.7'
    app = build()
})

afterEach(async () => {
    vi.useRealTimers()
    await store.close()
    rmSync(dir, { recursive: true, force: true })
})

/** For what no route does: the statements run on the test's own database. */
const sql = (statement: string, ...values: string[]) => {
    // biome-ignore lint/suspicious/noExplicitAny: Store exposes the dialect-specific auth database as unknown.
    const prepared = (store.authDatabase.db as any).$client.prepare(statement)

    return prepared.reader ? prepared.all(...values) : prepared.run(...values)
}

const browser = () =>
    new Browser({ [BASE]: async (request) => app.fetch(request), [idp.issuer]: idp.handle }, BASE)

const json = (body: unknown): RequestInit => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
})

async function signIn(email?: string) {
    people += 1
    const user: IdpUser = {
        sub: `person-${people}`,
        email: email ?? `p${people}@acme.test`,
        email_verified: true,
        name: `Person ${people}`
    }
    const b = browser()
    idp.login(user)
    const started = await b.fetch(
        `${AUTH}/sign-in/social`,
        json({ provider: 'oidc', callbackURL: '/projects' })
    )
    await b.navigate(((await started.json()) as { url: string }).url)
    const [row] = sql('select id from auth_user where email = ?', user.email) as Array<{ id: string }>

    return { b, id: row?.id as string, email: user.email, name: user.name }
}

type Person = Awaited<ReturnType<typeof signIn>>

/** Someone new with an organization of their own, which their session works in. */
async function founder(slug = 'acme') {
    const owner = await signIn()
    const made = await owner.b.fetch(`${AUTH}/organization/create`, json({ name: 'Acme', slug }))

    return { ...owner, orgId: ((await made.json()) as { id: string }).id }
}

/** As a confirmation with a passkey leaves the session. */
const prove = (who: Person) =>
    sql('update auth_session set passkey_at = ? where user_id = ?', new Date().toISOString(), who.id)

const invite = (by: Person, email: string, role = 'member') =>
    by.b.fetch(`${API}/org/invitations`, json({ email, role }))

async function invited(by: Person, email: string, role = 'member') {
    const response = await invite(by, email, role)
    expect(response.status).toBe(201)
    const { invitation, link } = (await response.json()) as { invitation: { id: string }; link: string }

    return { id: invitation.id, link, token: new URL(link).hash.slice('#token='.length) }
}

type Link = Awaited<ReturnType<typeof invited>>

const view = (who: Person, { id, token }: { id: string; token: string }) =>
    who.b.fetch(`${API}/invitations/${id}/view`, json({ token }))
const accept = (who: Person, { id, token }: { id: string; token: string }) =>
    who.b.fetch(`${API}/invitations/${id}/accept`, json({ token }))
const withdraw = (by: Person, { id }: { id: string }) =>
    by.b.fetch(`${API}/org/invitations/${id}`, { method: 'DELETE' })

const listed = async (by: Person) =>
    ((await (await by.b.fetch(`${API}/org/invitations`)).json()) as { items: Array<{ email: string }> }).items

/** The status and everything a problem says that is not of this one request. */
async function refusal(response: Response) {
    const { requestId, instance, ...said } = (await response.json()) as Record<string, unknown>

    return [response.status, said] as const
}

const codeOf = async (response: Response) => {
    const [status, { code }] = await refusal(response)

    return [status, code]
}

/** The id of what a refusal says, whose parameters tell nothing its English does not. */
async function named(response: Response) {
    const [, said] = await refusal(response)
    expect(untold(said)).toEqual([])

    return (said.words as { id: string }).id
}

/** Someone new who is a member holding `role`, by the invitation of `by`. */
async function joined(by: Person, role: string) {
    if (role !== 'member') prove(by)
    const email = `joins${++people}@acme.test`
    const link = await invited(by, email, role)
    const who = await signIn(email)
    expect((await accept(who, link)).status).toBe(200)

    return who
}

const members = () => (sql('select user_id from auth_member') as unknown[]).length

describe('an invitation', () => {
    it('is a link shown once, which the invited person takes to become a member', async () => {
        const owner = await founder()

        const response = await invite(owner, 'New.Hire@acme.test')

        expect([response.status, response.headers.get('cache-control')]).toEqual([201, 'no-store'])
        const made = (await response.json()) as { invitation: { id: string }; link: string }
        const { id } = made.invitation
        expect(made.invitation).toEqual({
            id,
            email: 'new.hire@acme.test',
            role: 'member',
            invitedBy: owner.name,
            usable: true,
            expiresAt: EXPIRES,
            createdAt: START.toISOString()
        })
        const link = new URL(made.link)
        expect([link.origin, link.pathname, link.search]).toEqual([BASE, `/invitations/${id}`, ''])
        expect(link.hash).toMatch(/^#token=[\w-]{43}$/)
        const token = link.hash.slice('#token='.length)
        // Signed over what it is for, and kept nowhere.
        expect(token).toBe(
            tokens.sign({ id, organizationId: owner.orgId, email: 'new.hire@acme.test', role: 'member' })
        )
        expect(JSON.stringify(sql('select * from auth_invitation'))).not.toContain(token)
        const list = await (await owner.b.fetch(`${API}/org/invitations`)).text()
        expect(JSON.parse(list).items).toEqual([made.invitation])
        expect(list).not.toContain(token)

        const hire = await signIn('new.hire@acme.test')
        const offer = {
            organization: { id: owner.orgId, name: 'Acme' },
            email: 'new.hire@acme.test',
            role: 'member',
            invitedBy: owner.name,
            expiresAt: EXPIRES,
            member: false
        }
        // Looking takes nothing.
        for (const _ of [1, 2]) {
            expect(await (await view(hire, { id, token })).json()).toEqual(offer)
        }
        const taken = await accept(hire, { id, token })

        expect(taken.status).toBe(200)
        expect(await taken.json()).toEqual({ organization: offer.organization, role: 'member' })
        // Their session works in the organization now, as a member of it.
        expect(await codeOf(await hire.b.fetch(`${API}/org/invitations`))).toEqual([403, 'auth.forbidden'])
        expect(await listed(owner)).toEqual([])
        expect(await codeOf(await accept(hire, { id, token }))).toEqual([404, 'invitation.unusable'])
        const event = (type: string, { id: actor }: Person) => ({
            type: `org.member.${type}`,
            orgId: owner.orgId,
            invitationId: id,
            role: 'member',
            actor: `user:${actor}`,
            ip: address,
            userAgent: null
        })
        expect(events).toEqual([event('invited', owner), event('joined', hire)])
    })

    it('takes the roles an earlier membership left, recording who accepted and from where', async () => {
        const owner = await founder()
        const who = await signIn(`left${people}@acme.test`)
        const projectId = ids.next()
        await store.createProject({
            id: projectId,
            orgId: owner.orgId,
            slug: 'web',
            name: 'Web',
            now: clock.now(),
            admin: { bindingId: ids.next(), userId: owner.id }
        })
        await store.setProjectRoles(
            { orgId: owner.orgId },
            {
                projectId,
                userId: who.id,
                roles: ['builder'],
                expiresAt: null,
                ids: [ids.next()],
                by: owner.id,
                now: clock.now()
            }
        )
        const link = await invited(owner, who.email)

        expect((await accept(who, link)).status).toBe(200)
        expect(taken).toEqual([
            {
                organizationId: owner.orgId,
                userId: who.id,
                projectId,
                roles: ['builder'],
                actor: who.id,
                ip: address,
                userAgent: null
            }
        ])
        expect(await store.projectRolesOf({ orgId: owner.orgId }, projectId, who.id, clock.now())).toEqual([])
        expect(events.map(({ type }) => type)).toEqual(['org.member.invited', 'org.member.joined'])
    })

    it('answers the same whatever is wrong with its link', async () => {
        const owner = await founder()
        const admin = await joined(owner, 'admin')
        const other = await joined(owner, 'admin')
        const before = members()
        const past = new Date(START.getTime() - 1).toISOString()
        const set = (column: string, value: string, { id }: Link) =>
            sql(`update auth_invitation set ${column} = ? where id = ?`, value, id)
        const roleOf = (role: string, who: Person) =>
            sql('update auth_member set role = ? where user_id = ?', role, who.id)
        const cases: Array<[string, Person, (link: Link, email: string) => unknown]> = [
            ['a wrong token', owner, (link) => Object.assign(link, { token: 'a'.repeat(43) })],
            ['no token', owner, (link) => Object.assign(link, { token: '' })],
            ['an unknown id', owner, (link) => Object.assign(link, { id: ids.next() })],
            ['no id at all', owner, (link) => Object.assign(link, { id: 'nothing' })],
            ['expired', owner, (link) => set('expires_at', past, link)],
            ['withdrawn', owner, (link) => withdraw(owner, link)],
            ['used', owner, (link) => set('status', 'accepted', link)],
            ['a changed address', owner, (link) => set('email', 'changed@acme.test', link)],
            ['a changed role', owner, (link) => set('role', 'admin', link)],
            [
                'another master key',
                owner,
                (link, email) => {
                    const newer = createInvitationTokens([Buffer.alloc(32, 8).toString('base64')])
                    link.token = newer.sign({
                        id: link.id,
                        organizationId: owner.orgId,
                        email,
                        role: 'member'
                    })
                }
            ],
            ['a demoted inviter', admin, () => roleOf('member', admin)],
            ['a removed inviter', other, () => sql('delete from auth_member where user_id = ?', other.id)]
        ]
        const answers: unknown[] = []

        for (const [name, by, spoil] of cases) {
            const email = `case${++people}@acme.test`
            const link = await invited(by, email)
            const who = await signIn(name === 'a changed address' ? 'changed@acme.test' : email)
            await spoil(link, email)
            answers.push([name, await refusal(await view(who, link)), await refusal(await accept(who, link))])
        }

        const same = expect.objectContaining({
            code: 'invitation.unusable',
            words: { id: 'invitation.unusable' }
        })
        const first = (answers[0] as unknown[])[1]
        expect(first).toEqual([404, same])
        expect(answers).toEqual(cases.map(([name]) => [name, first, first]))
        // Only the one who was removed is fewer, and nobody more.
        expect(members()).toBe(before - 1)
    })

    it('tells someone signed in with another address only that it is not theirs', async () => {
        const owner = await founder()
        const link = await invited(owner, 'meant@acme.test')
        const stranger = await signIn('stranger@acme.test')

        for (const ask of [view, accept]) {
            const [status, said] = await refusal(await ask(stranger, link))

            expect([status, said.code]).toEqual([403, 'invitation.other_address'])
            expect(said.words).toEqual({
                id: 'invitation.other_address',
                params: { email: 'stranger@acme.test' }
            })
            expect(untold(said)).toEqual([])
            expect(said.detail).toContain('stranger@acme.test')
            for (const theirs of ['Acme', 'meant@acme.test', owner.name, owner.orgId]) {
                expect(JSON.stringify(said)).not.toContain(theirs)
            }
        }
        expect((await accept(await signIn('meant@acme.test'), link)).status).toBe(200)
    })

    it('asks for a sign-in first, and for the token in the body', async () => {
        const owner = await founder()
        const link = await invited(owner, 'later@acme.test')
        const nobody = { ...owner, b: browser() }

        for (const ask of [view, accept]) {
            expect(await codeOf(await ask(nobody, link))).toEqual([401, 'auth.unauthenticated'])
            expect(await named(await ask(nobody, link))).toBe('auth.unauthenticated.invitation')
        }
        const who = await signIn('later@acme.test')
        const bare = await who.b.fetch(`${API}/invitations/${link.id}/accept`, json({}))
        expect(await named(bare.clone())).toBe('validation.failed.invitation_token')
        expect(await codeOf(bare)).toEqual([422, 'validation.failed'])
    })

    it('says so to someone who is a member already', async () => {
        const owner = await founder()
        const link = await invited(owner, 'both@acme.test')
        const who = await signIn('both@acme.test')
        await store.authDatabase.memberWrites(store.authDatabase.db).add(
            {
                id: ids.next(),
                organizationId: owner.orgId,
                userId: who.id,
                role: 'member',
                createdAt: clock.now()
            },
            clock.now()
        )

        expect(await (await view(who, link)).json()).toMatchObject({ member: true })
        const [status, said] = await refusal(await accept(who, link))
        expect([status, said.code, said.organizationId]).toEqual([
            409,
            'invitation.already_member',
            owner.orgId
        ])
        expect([said.words, untold(said)]).toEqual([
            { id: 'invitation.already_member.you', params: { organization: 'Acme' } },
            []
        ])
        const person = await invite(owner, 'both@acme.test')
        expect(await named(person.clone())).toBe('invitation.already_member.person')
        expect(await codeOf(person)).toEqual([409, 'invitation.already_member'])
        // Closed, and nobody joined by it.
        expect(await listed(owner)).toEqual([])
        expect(events.map(({ type }) => type)).toEqual(['org.member.invited'])
    })

    it('is made, listed and withdrawn by owners and admins only', async () => {
        const owner = await founder()
        const admin = await joined(owner, 'admin')
        const member = await joined(owner, 'member')
        const link = await invited(admin, 'one@acme.test')

        for (const response of [
            await member.b.fetch(`${API}/org/invitations`),
            await invite(member, 'two@acme.test'),
            await withdraw(member, link)
        ]) {
            expect(await named(response.clone())).toBe('auth.forbidden.invite')
            expect(await codeOf(response)).toEqual([403, 'auth.forbidden'])
        }
        prove(admin)
        const [status, said] = await refusal(await invite(admin, 'boss@acme.test', 'owner'))
        expect([status, said.code, said.title, said.permission]).toEqual([
            403,
            'auth.forbidden',
            'Only an owner can invite an owner',
            undefined
        ])
        expect(said.words).toEqual({ id: 'auth.forbidden.invite_owner' })
        expect(await named(await invite(owner, 'nobody', 'member'))).toBe('validation.failed.invitation')
        const huge = await invite(owner, `${'a'.repeat(5_000)}@acme.test`)
        expect(await named(huge)).toBe('request.too_large.invitation')
        expect(await named(await invite(owner, 'one@acme.test'))).toBe('invitation.already_invited')
        expect(await codeOf(await invite(owner, 'one@acme.test'))).toEqual([
            409,
            'invitation.already_invited'
        ])
        const elsewhere = await founder('other')
        expect(await named(await withdraw(elsewhere, link))).toBe('not_found.invitation')
        expect(await codeOf(await withdraw(elsewhere, link))).toEqual([404, 'not_found'])
        expect(await listed(elsewhere)).toEqual([])
        const nobody = { ...owner, b: browser() }
        expect(await codeOf(await invite(nobody, 'two@acme.test'))).toEqual([401, 'auth.unauthenticated'])
        expect(await listed(admin)).toEqual([expect.objectContaining({ email: 'one@acme.test' })])

        expect((await withdraw(admin, link)).status).toBe(204)

        expect(await listed(owner)).toEqual([])
        expect(await codeOf(await withdraw(owner, link))).toEqual([404, 'not_found'])
        expect(events.at(-1)).toEqual({
            type: 'org.member.invitation_withdrawn',
            orgId: owner.orgId,
            invitationId: link.id,
            actor: `user:${admin.id}`,
            ip: address,
            userAgent: null
        })
    })

    it('lists who is a member for owners and admins of their own organization, and nobody else', async () => {
        const owner = await founder()
        vi.setSystemTime(START.getTime() + 1_000)
        const admin = await joined(owner, 'admin')
        vi.setSystemTime(START.getTime() + 2_000)
        const member = await joined(owner, 'member')
        const stranger = await signIn('stranger@acme.test')
        vi.setSystemTime(START.getTime() + 3_000)
        const otherOwner = await founder('other')
        vi.setSystemTime(START.getTime() + 4_000)
        const otherMember = await joined(otherOwner, 'member')
        const members = (who: Person) => who.b.fetch(`${API}/org/members`)
        const row = ({ id, name, email }: Person, role: string) => ({
            id: expect.any(String),
            userId: id,
            name,
            email,
            role
        })

        for (const who of [owner, admin]) {
            const response = await members(who)
            expect([response.status, await response.json()]).toEqual([
                200,
                { items: [row(owner, 'owner'), row(admin, 'admin'), row(member, 'member')] }
            ])
        }

        const aboutThem = [owner, admin, member].flatMap(({ id, name, email }) => [id, name, email])
        const refused = async (who: Person) => {
            const response = await members(who)
            const text = await response.text()
            for (const value of aboutThem) expect(text).not.toContain(value)
            return [response.status, (JSON.parse(text) as { code?: string }).code]
        }
        expect(await refused(member)).toEqual([403, 'auth.forbidden'])
        expect(await named(await members(member))).toBe('auth.forbidden.members')
        expect(await refused(stranger)).toEqual([403, 'auth.no_organization'])
        expect(await refused({ ...owner, b: browser() })).toEqual([401, 'auth.unauthenticated'])
        expect(await refused(otherMember)).toEqual([403, 'auth.forbidden'])

        const theirs = await members(otherOwner)
        const text = await theirs.text()
        for (const value of aboutThem) expect(text).not.toContain(value)
        expect([theirs.status, JSON.parse(text)]).toEqual([
            200,
            { items: [row(otherOwner, 'owner'), row(otherMember, 'member')] }
        ])
    })

    it('takes a passkey confirmation to invite an owner or admin', async () => {
        const owner = await founder()

        for (const role of ['admin', 'owner']) {
            const response = await invite(owner, `${role}@acme.test`, role)
            expect(await named(response.clone())).toBe('auth.passkey_required.invite')
            expect(await codeOf(response)).toEqual([403, 'auth.passkey_required'])
        }
        expect((await invite(owner, 'plain@acme.test')).status).toBe(201)
        prove(owner)
        for (const role of ['admin', 'owner']) {
            expect((await invite(owner, `${role}@acme.test`, role)).status).toBe(201)
        }
    })

    it('names an invitation in the refusal of a server that takes no passkey', async () => {
        app = build(undefined, clock, { stepUpLacks: async () => ({ unavailable: 'no address is set' }) })
        const owner = await founder()

        const response = await invite(owner, 'boss@acme.test', 'admin')

        expect(await named(response.clone())).toBe('auth.passkey_unavailable.invite')
        expect(await codeOf(response)).toEqual([403, 'auth.passkey_unavailable'])
    })

    it.each([
        [
            'YOU_ARE_NOT_ALLOWED_TO_INVITE_USERS_TO_THIS_ORGANIZATION',
            'Not allowed',
            { id: 'invitation.refused.not_allowed' }
        ],
        ['SOMETHING_ELSE', '', { id: 'invitation.refused.again' }],
        [
            'SOMETHING_ELSE',
            'The library says no.',
            { id: 'invitation.refused.library', params: { why: 'The library says no.' } }
        ]
    ])('names the refusal the sign-in library answers %s "%s" with', (code, message, words) => {
        const refused = otherRefusal(code, message)

        expect([refused.title, refused.words, untold(refused)]).toEqual(['Not invited', words, []])
    })

    it('asks for the passkey again where the proof ran out between the two checks of it', async () => {
        // The routes' clock is behind the sign-in library's, which judges last.
        app = build(undefined, { now: () => new Date(Date.now() - 4 * 60_000) })
        const owner = await founder()
        prove(owner)
        vi.setSystemTime(START.getTime() + 6 * 60_000)

        const response = await invite(owner, 'late@acme.test', 'admin')

        expect(await codeOf(response)).toEqual([403, 'auth.passkey_required'])
    })

    it('is marked once its sender may no longer give the role, and gives way to a new one', async () => {
        const owner = await founder()
        const admin = await joined(owner, 'admin')
        const dead = await invited(admin, 'left@acme.test')
        sql('update auth_member set role = ? where user_id = ?', 'member', admin.id)

        expect(await listed(owner)).toEqual([expect.objectContaining({ id: dead.id, usable: false })])
        const again = await invited(owner, 'left@acme.test')

        expect(await listed(owner)).toEqual([expect.objectContaining({ id: again.id, usable: true })])
    })

    it('counts towards the limit only while it is open', async () => {
        app = build({ pendingInvitations: 2 })
        const owner = await founder()
        const first = await invited(owner, 'a@acme.test')
        await invited(owner, 'b@acme.test')

        const full = await invite(owner, 'c@acme.test')
        expect(await named(full.clone())).toBe('invitation.limit')
        expect(await codeOf(full)).toEqual([409, 'invitation.limit'])
        sql('update auth_invitation set expires_at = ? where id = ?', START.toISOString(), first.id)

        expect((await invite(owner, 'c@acme.test')).status).toBe(201)
        expect((await listed(owner)).map(({ email }) => email).sort()).toEqual(['b@acme.test', 'c@acme.test'])
    })

    it('stays open where the organization takes no more members', async () => {
        app = build({ membersPerOrganization: 2 })
        const owner = await founder()
        const link = await invited(owner, 'third@acme.test')
        await joined(owner, 'member')

        const who = await signIn('third@acme.test')

        expect(await named(await accept(who, link))).toBe('invitation.organization_full')
        expect(await codeOf(await accept(who, link))).toEqual([409, 'invitation.organization_full'])
        expect(await listed(owner)).toEqual([expect.objectContaining({ email: 'third@acme.test' })])
    })

    it('limits how often a link is tried, by the invitation and by the address', async () => {
        const owner = await founder()
        const who = await signIn()
        const guess = (id: string) => view(who, { id, token: 'guess' })
        const one = ids.next()

        for (let tries = 0; tries < 10; tries += 1) expect((await guess(one)).status).toBe(404)
        const eleventh = await guess(one.toUpperCase())
        expect(await named(eleventh.clone())).toBe('rate_limited.wait_minute')
        expect([eleventh.headers.get('retry-after'), ...(await codeOf(eleventh))]).toEqual([
            '60',
            429,
            'rate_limited'
        ])
        // Someone else's tries at it are their own, so nobody shuts the invited person out.
        expect((await view(await signIn(), { id: one, token: 'guess' })).status).toBe(404)
        // From this address: 12 so far, and 18 more make the 30.
        for (let tries = 0; tries < 18; tries += 1) expect((await guess(ids.next())).status).toBe(404)
        expect(await codeOf(await guess(ids.next()))).toEqual([429, 'rate_limited'])
        address = '203.0.113.9'
        expect((await guess(ids.next())).status).toBe(404)
        address = '198.51.100.7'
        vi.setSystemTime(START.getTime() + 61_000)
        expect((await guess(one)).status).toBe(404)
        expect((await listed(owner)).length).toBe(0)
    })
})
