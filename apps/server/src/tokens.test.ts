// SPDX-License-Identifier: Apache-2.0
// API tokens over HTTP (.plan/12 §7, D-12.27): the real SQLite store and token format, with Better Auth
// replaced by a fake whose session is whatever the `__Host-grant_session` cookie names.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApiTokens } from '@grantgate/auth'
import { uuidv7Generator } from '@grantgate/core'
import { openSqlite, type Store } from '@grantgate/db'
import { untold } from '@grantgate/words/testing'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type ApiTokenVariables, requireApiToken } from './api-token-auth.ts'
import { fakeAuth, type Person } from './auth.fixtures.ts'
import { createDescribedApp as createApp } from './openapi.fixtures.ts'

const BASE = 'https://grant.test'
let now = new Date('2026-12-09T10:00:00Z')
const clock = { now: () => now }
const ids = uuidv7Generator(clock)

describe('API tokens over HTTP', () => {
    let dir: string
    let store: Store
    let app: ReturnType<typeof createApp>
    let people: Map<string, Person>
    let events: Array<{
        type: string
        tokenId: string
        orgId: string
        actor: string
        projectId?: string | null
    }>
    const org = ids.next()
    const otherOrg = ids.next()
    const project = ids.next()
    const tokens = createApiTokens()

    const person = (roles: Record<string, string>, active: string | null = org) => {
        const id = ids.next()

        people.set(id, { id, active, roles })
        return { cookie: `__Host-grant_session=${id}`, origin: BASE }
    }

    beforeEach(async () => {
        now = new Date('2026-12-09T10:00:00Z')
        dir = mkdtempSync(join(tmpdir(), 'grant-tokens-'))
        store = openSqlite(join(dir, 'grant.db'))
        people = new Map()
        events = []
        await store.createProject({ id: project, orgId: org, slug: 'web', name: 'Web', now })
        await store.createProject({ id: ids.next(), orgId: otherOrg, slug: 'theirs', name: 'Theirs', now })

        app = createApp({
            version: '0.0.0-test',
            baseUrl: BASE,
            identity: {
                auth: fakeAuth(people, () => now),
                setup: {
                    setup: store,
                    tokens: {
                        issue: async () => ({ token: '', hash: '' }),
                        isWellFormed: () => false,
                        hash: async () => '',
                        verify: async () => false
                    },
                    clock,
                    ids
                },
                providers: [],
                passkey: false,
                projects: { store, clock, ids },
                tokens: {
                    ports: { apiTokens: store, tokens, clock, ids },
                    projects: store,
                    onEvent: (event) => events.push(event)
                }
            }
        })
    })

    afterEach(async () => {
        await store.close()
        rmSync(dir, { recursive: true, force: true })
    })

    const create = (headers: Record<string, string>, body: unknown) =>
        app.request(`${BASE}/api/v1/tokens`, {
            method: 'POST',
            headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify(body)
        })

    it('lets an owner create a CI token for a project, shown once, then listed without it', async () => {
        const owner = person({ [org]: 'owner' })
        const response = await create(owner, {
            project: 'web',
            name: 'release pipeline',
            scopes: ['release.create']
        })

        expect(response.status).toBe(201)
        expect(response.headers.get('cache-control')).toBe('no-store')
        const { token, apiToken } = (await response.json()) as {
            token: string
            apiToken: { id: string; display: string }
        }

        expect(token).toMatch(/^grant_ci_[0-9A-Za-z]{49}$/)
        expect(apiToken).toMatchObject({
            kind: 'ci',
            projectId: project,
            name: 'release pipeline',
            display: `${token.slice(0, 13)}…${token.slice(-4)}`,
            scopes: ['release.create'],
            expiresAt: '2027-03-09T10:00:00.000Z',
            revokedAt: null
        })
        expect(events).toEqual([
            {
                type: 'token.created',
                tokenId: apiToken.id,
                orgId: org,
                actor: expect.stringMatching(/^user:/),
                scopes: ['release.create'],
                projectId: project,
                ip: null,
                userAgent: null
            }
        ])

        const listed = await app.request(`${BASE}/api/v1/tokens?project=${project}`, { headers: owner })
        const body = await listed.text()

        expect(JSON.parse(body)).toEqual({
            items: [expect.objectContaining({ id: apiToken.id })],
            nextCursor: null
        })
        expect(body).not.toContain(token)
        expect(body).not.toContain('hash')
    })

    it('gives no token action.run, and says what works', async () => {
        const response = await create(person({ [org]: 'owner' }), {
            project: 'web',
            name: 'deploy',
            scopes: ['release.create', 'action.run']
        })

        expect(response.status).toBe(422)
        expect(await response.json()).toMatchObject({
            code: 'validation.failed',
            detail: expect.stringContaining('takes a signed-in person. Announce the release with the token'),
            errors: [{ pointer: '/scopes' }]
        })
        expect(await store.listApiTokens({ orgId: org }, { since: now, limit: 10 })).toEqual([])
        expect(events).toEqual([])
    })

    it('lets admins in, and keeps members and other organizations out', async () => {
        expect((await create(person({ [org]: 'admin' }), { project: 'web', name: 'ci' })).status).toBe(201)

        const member = await create(person({ [org]: 'member' }), { project: 'web', name: 'ci' })
        expect(member.status).toBe(403)
        const refusal = await member.json()
        expect(refusal).toMatchObject({
            code: 'auth.forbidden',
            permission: 'token.manage',
            words: { id: 'auth.forbidden.tokens' }
        })
        expect(untold(refusal as Parameters<typeof untold>[0])).toEqual([])

        // Another organization's project is not found from here, by slug or id.
        const owner = person({ [org]: 'owner' })
        const theirs = await create(owner, { project: 'theirs', name: 'ci' })
        expect(theirs.status).toBe(404)
        expect(await theirs.json()).toMatchObject({ words: { id: 'not_found.config_project' } })
        expect((await app.request(`${BASE}/api/v1/tokens?project=theirs`, { headers: owner })).status).toBe(
            404
        )
    })

    it('says who must sign in or choose an organization', async () => {
        expect((await create({ origin: BASE }, { project: 'web', name: 'ci' })).status).toBe(401)

        const none = await create(person({}, null), { project: 'web', name: 'ci' })
        expect(none.status).toBe(403)
        expect(await none.json()).toMatchObject({
            code: 'auth.no_organization',
            detail: expect.stringMatching(/not in an organization/)
        })

        const several = await create(person({ [org]: 'owner', [otherOrg]: 'owner' }, null), {
            project: 'web',
            name: 'ci'
        })
        expect(await several.json()).toMatchObject({
            code: 'auth.no_organization',
            detail: expect.stringMatching(/choose one/)
        })

        // A page that says which organization it acts for is refused once the session works in another one,
        // or in none.
        const both = person({ [org]: 'owner', [otherOrg]: 'owner' }, otherOrg)
        const elsewhereNow = await create(
            { ...both, 'x-grant-organization': org.toUpperCase() },
            { project: 'web', name: 'ci' }
        )
        expect(elsewhereNow.status).toBe(409)
        expect(await elsewhereNow.json()).toMatchObject({
            code: 'auth.organization_changed',
            organizationId: otherOrg
        })
        const noneNow = await create(
            { ...person({ [org]: 'owner', [otherOrg]: 'owner' }, null), 'x-grant-organization': org },
            { project: 'web', name: 'ci' }
        )
        expect(await noneNow.json()).toMatchObject({
            code: 'auth.organization_changed',
            organizationId: null
        })
        const same = await create(
            { ...person({ [org]: 'owner' }), 'x-grant-organization': org.toUpperCase() },
            { project: 'web', name: 'ci' }
        )
        expect(same.status).toBe(201)

        // With one organization and none active, that one is used.
        expect((await create(person({ [org]: 'owner' }, null), { project: 'web', name: 'ci' })).status).toBe(
            201
        )

        // Active in an organization they have since left, with none or one left to work in.
        const left = await create(person({}, org), { project: 'web', name: 'ci' })
        expect(await left.json()).toMatchObject({
            code: 'auth.no_organization',
            detail: expect.stringMatching(/not in an organization/)
        })
        const elsewhere = await create(person({ [otherOrg]: 'owner', [ids.next()]: 'owner' }, org), {
            project: 'web',
            name: 'ci'
        })
        expect(await elsewhere.json()).toMatchObject({
            detail: expect.stringMatching(/no longer a member of the organization you chose/)
        })
        // With only one left, that one is used: here, another organization, where `web` is not found.
        expect(
            (await create(person({ [otherOrg]: 'owner' }, org), { project: 'web', name: 'ci' })).status
        ).toBe(404)
    })

    it('says which fields are wrong', async () => {
        const owner = person({ [org]: 'owner' })
        const shape = await create(owner, { project: 'web' })

        expect(shape.status).toBe(422)
        expect(await shape.json()).toMatchObject({
            code: 'validation.failed',
            errors: [{ pointer: '/name' }],
            words: { id: 'validation.failed.token_body' }
        })

        const values = await create(owner, {
            project: 'web',
            name: ' ',
            scopes: ['token.manage'],
            expiresInDays: 400
        })
        expect(await values.json()).toMatchObject({
            code: 'validation.failed',
            errors: [{ pointer: '/name' }, { pointer: '/scopes' }, { pointer: '/expiresInDays' }]
        })

        // What a person types is named: a scope is a CI's to ask for.
        for (const [body, id] of [
            [{ project: 'web', name: ' ' }, 'token.invalid.name'],
            [{ project: 'web', name: 'ci', expiresInDays: 400 }, 'token.invalid.days'],
            [{ project: 'web', name: ' ', expiresInDays: 0 }, 'token.invalid.both']
        ] as const) {
            const refused = (await (await create(owner, body)).json()) as Parameters<typeof untold>[0]
            expect(refused).toMatchObject({ words: { id } })
            expect(untold(refused)).toEqual([])
        }
        const huge = await create(owner, { project: 'web', name: 'a'.repeat(9_000) })
        expect(await huge.json()).toMatchObject({ words: { id: 'request.too_large.token' } })
    })

    it('revokes a token once, only in its own organization', async () => {
        const owner = person({ [org]: 'owner' })
        const { apiToken } = (await (await create(owner, { project: 'web', name: 'ci' })).json()) as {
            apiToken: { id: string }
        }
        const revoke = (headers: Record<string, string>, id = apiToken.id.toUpperCase()) =>
            app.request(`${BASE}/api/v1/tokens/${id}`, { method: 'DELETE', headers })

        expect((await revoke(person({ [otherOrg]: 'owner' }, otherOrg))).status).toBe(404)
        expect((await revoke(person({ [org]: 'member' }))).status).toBe(403)
        expect((await revoke(owner)).status).toBe(204)
        expect(await (await revoke(owner)).json()).toMatchObject({ words: { id: 'not_found.token' } })
        expect((await revoke(owner)).status).toBe(404)
        // The token was named in capitals: the event keeps its id as stored, and its project.
        expect(events).toMatchObject([
            { type: 'token.created', tokenId: apiToken.id, projectId: project },
            { type: 'token.revoked', tokenId: apiToken.id, projectId: project }
        ])

        const listed = (await (await app.request(`${BASE}/api/v1/tokens`, { headers: owner })).json()) as {
            items: Array<{ revokedAt: string | null }>
        }
        expect(listed.items[0]?.revokedAt).toBe(now.toISOString())
    })

    it('lists the projects of the organization to anyone in it', async () => {
        const response = await app.request(`${BASE}/api/v1/projects`, {
            headers: person({ [org]: 'member' })
        })

        expect(await response.json()).toEqual({
            items: [{ id: project, slug: 'web', name: 'Web', archived: false }],
            nextCursor: null
        })
        expect((await app.request(`${BASE}/api/v1/projects`)).status).toBe(401)
    })

    describe('requireApiToken', () => {
        const route = (permission: 'release.create' | 'action.run') =>
            new Hono<{ Variables: ApiTokenVariables }>()
                .use(
                    '/projects/:project/*',
                    requireApiToken({
                        ports: { apiTokens: store, tokens, clock },
                        projects: store,
                        permission,
                        clientIp: () => '198.51.100.7'
                    })
                )
                .post('/projects/:project/releases', (c) =>
                    c.json({ tokenId: c.get('apiToken').id, projectId: c.get('project').id })
                )

        async function issued(scopes: string[] = ['release.create']) {
            const owner = person({ [org]: 'owner' })

            return (await (await create(owner, { project: 'web', name: 'ci', scopes })).json()) as {
                token: string
                apiToken: { id: string }
            }
        }

        const call = (permission: 'release.create' | 'action.run', token?: string, ref = 'web') =>
            route(permission).request(`/projects/${ref}/releases`, {
                method: 'POST',
                headers: token ? { authorization: `Bearer ${token}` } : {},
                body: 'not read'
            })

        it('lets a live token with the permission through and records its use', async () => {
            const { token, apiToken } = await issued()
            const response = await call('release.create', token)

            expect(await response.json()).toEqual({ tokenId: apiToken.id, projectId: project })
            expect((await call('release.create', token, project)).status).toBe(200)
            expect(await store.listApiTokens({ orgId: org }, { since: now, limit: 10 })).toMatchObject([
                { lastUsedAt: now, lastUsedIp: '198.51.100.7' }
            ])
        })

        it('lets a token that was given action.run earlier go on announcing', async () => {
            const old = await tokens.issue('ci')

            await store.createApiToken({
                id: ids.next(),
                orgId: org,
                kind: 'ci',
                projectId: project,
                userId: null,
                name: 'old',
                prefix: old.prefix,
                last4: old.last4,
                scopes: ['release.create', 'action.run'],
                source: 'manual',
                expiresAt: new Date(now.getTime() + 86_400_000),
                createdBy: null,
                createdAt: now,
                hash: old.hash
            })

            expect((await call('release.create', old.token)).status).toBe(200)
        })

        it('refuses a missing, wrong, revoked or expired token, and one without the permission', async () => {
            const { token, apiToken } = await issued()

            for (const presented of [undefined, `grant_ci_${'0'.repeat(49)}`]) {
                const response = await call('release.create', presented)

                expect(response.status).toBe(401)
                expect(response.headers.get('www-authenticate')).toBe('Bearer')
            }

            const scoped = await call('action.run', token)
            expect(scoped.status).toBe(403)
            expect(await scoped.json()).toMatchObject({ code: 'auth.forbidden', permission: 'action.run' })

            now = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000)
            expect((await call('release.create', token)).status).toBe(401)

            now = new Date('2026-12-09T10:00:00Z')
            await store.revokeApiToken({ orgId: org }, apiToken.id, now)
            expect((await call('release.create', token)).status).toBe(401)
        })

        it('acts for its own project only, not another in its organization or elsewhere', async () => {
            const { token } = await issued()

            await store.createProject({ id: ids.next(), orgId: org, slug: 'app', name: 'App', now })

            for (const ref of ['app', 'theirs', 'nope']) {
                const response = await call('release.create', token, ref)

                expect(response.status).toBe(404)
                expect(await response.json()).toMatchObject({
                    code: 'not_found',
                    detail: `This token has no project ${ref}.`
                })
            }
        })

        it('does not take personal tokens yet', async () => {
            const { token, hash, prefix, last4 } = await tokens.issue('pat')

            await store.createApiToken({
                id: ids.next(),
                orgId: org,
                kind: 'pat',
                projectId: null,
                userId: ids.next(),
                name: 'laptop',
                prefix,
                last4,
                hash,
                scopes: ['release.create'],
                source: 'manual',
                expiresAt: new Date(now.getTime() + 60_000),
                createdBy: null,
                createdAt: now
            })
            const refused = await call('release.create', token)

            expect(refused.status).toBe(401)
            expect(await refused.json()).toMatchObject({ detail: 'A personal token is not taken here.' })
            // Turned away before it was looked up: its use is not recorded.
            expect((await store.findApiTokenByHash(hash))?.lastUsedAt).toBeNull()
        })
    })

    it('pages the token list, leaving out tokens revoked over 30 days ago', async () => {
        const owner = person({ [org]: 'owner' })

        for (const name of ['one', 'two', 'three']) {
            await create(owner, { project: 'web', name })
            now = new Date(now.getTime() + 1000)
        }

        const page = async (query: string) =>
            (await (
                await app.request(`${BASE}/api/v1/tokens?project=web&${query}`, { headers: owner })
            ).json()) as {
                items: Array<{ id: string; name: string }>
                nextCursor: string | null
            }
        const first = await page('limit=2')
        const second = await page(`limit=2&cursor=${first.nextCursor}`)

        expect(first.items.map((item) => item.name)).toEqual(['three', 'two'])
        expect(second).toMatchObject({ items: [{ name: 'one' }], nextCursor: null })

        await app.request(`${BASE}/api/v1/tokens/${second.items[0]?.id}`, {
            method: 'DELETE',
            headers: owner
        })
        now = new Date(now.getTime() + 31 * 24 * 60 * 60 * 1000)
        expect((await page('')).items.map((item) => item.name)).toEqual(['three', 'two'])

        for (const query of ['limit=0', 'limit=201', 'cursor=junk']) {
            const response = await app.request(`${BASE}/api/v1/tokens?${query}`, { headers: owner })

            expect(response.status).toBe(422)
        }
    })

    it('lets a person choose the organization to work in, among their own', async () => {
        const headers = person({ [org]: 'member', [otherOrg]: 'owner' }, null)
        const choose = (organizationId: string) =>
            app.request(`${BASE}/api/v1/me/active-org`, {
                method: 'POST',
                headers: { ...headers, 'content-type': 'application/json' },
                body: JSON.stringify({ organizationId })
            })

        expect((await app.request(`${BASE}/api/v1/projects`, { headers })).status).toBe(403)

        const chosen = await choose(otherOrg)
        expect(chosen.status).toBe(200)
        expect(chosen.headers.get('x-active-set')).toBe(otherOrg)
        expect(await (await app.request(`${BASE}/api/v1/projects`, { headers })).json()).toEqual({
            items: [expect.objectContaining({ slug: 'theirs' })],
            nextCursor: null
        })

        expect((await choose(ids.next())).status).toBe(404)
        expect(
            (await app.request(`${BASE}/api/v1/me/active-org`, { method: 'POST', headers: { origin: BASE } }))
                .status
        ).toBe(401)
    })

    it('does not choose an organization for a page opened for someone else', async () => {
        const headers = person({ [org]: 'member', [otherOrg]: 'owner' }, null)
        const choose = (viewer: string) =>
            app.request(`${BASE}/api/v1/me/active-org`, {
                method: 'POST',
                headers: { ...headers, 'content-type': 'application/json', 'x-grant-viewer': viewer },
                body: JSON.stringify({ organizationId: otherOrg })
            })

        const refused = await choose(ids.next())

        expect(refused.status).toBe(409)
        expect(await refused.json()).toMatchObject({
            code: 'auth.session_changed',
            detail: 'Another account is signed in now, so nothing was changed. Reload the page to work with it.'
        })
        expect(refused.headers.get('x-active-set')).toBeNull()

        const me = await app.request(`${BASE}/api/v1/me`, { headers })
        const { user } = (await me.json()) as { user: { id: string } }
        expect((await choose(user.id)).status).toBe(200)
    })

    it('pages projects by slug, and refuses a cursor it did not make', async () => {
        const headers = person({ [org]: 'member' })

        for (const slug of ['api', 'docs']) {
            await store.createProject({ id: ids.next(), orgId: org, slug, name: slug, now })
        }

        const page = async (query: string) =>
            (await (await app.request(`${BASE}/api/v1/projects?${query}`, { headers })).json()) as {
                items: Array<{ slug: string }>
                nextCursor: string | null
            }
        const first = await page('limit=2')
        const second = await page(`limit=2&cursor=${first.nextCursor}`)

        expect(first.items.map((item) => item.slug)).toEqual(['api', 'docs'])
        expect(second).toMatchObject({ items: [{ slug: 'web' }], nextCursor: null })

        const cursor = (parts: unknown) => Buffer.from(JSON.stringify(parts)).toString('base64url')
        const owner = person({ [org]: 'owner' })

        for (const bad of [
            cursor(['-005000-01-01T00:00:00.000Z', project]),
            cursor(['2026-12-09', project]),
            cursor(['2026-12-09T10:00:00.000Z']),
            cursor({ not: 'a list' }),
            // A token's id is a UUID: text order, which SQLite would use, is no order Postgres knows.
            cursor(['2026-12-09T10:00:00.000Z', 'zzz'])
        ]) {
            const response = await app.request(`${BASE}/api/v1/tokens?cursor=${bad}`, { headers: owner })

            expect(response.status).toBe(422)
            expect(await response.json()).toMatchObject({ errors: [{ pointer: '/cursor' }] })
        }
        expect(
            (await app.request(`${BASE}/api/v1/projects?cursor=${cursor([42])}`, { headers })).status
        ).toBe(422)
        // No slug holds U+0000, which Postgres cannot compare.
        expect(
            (await app.request(`${BASE}/api/v1/projects?cursor=${cursor(['a\u0000'])}`, { headers })).status
        ).toBe(422)
    })

    it('tells the dashboard which organization it works in and what the person may do there', async () => {
        const me = async (headers: Record<string, string>) =>
            (await (await app.request(`${BASE}/api/v1/me`, { headers })).json()) as {
                workingOrganizationId: string | null
                permissions: string[]
            }

        expect(await me(person({ [org]: 'owner' }))).toMatchObject({
            workingOrganizationId: org,
            permissions: expect.arrayContaining(['token.manage', 'release.create'])
        })
        expect(await me(person({ [org]: 'member' }))).toMatchObject({ permissions: ['project.create'] })
        // The chosen one was left; the only one left is where they work.
        expect(await me(person({ [otherOrg]: 'admin' }, org))).toMatchObject({
            workingOrganizationId: otherOrg
        })
        expect(await me(person({ [org]: 'owner', [otherOrg]: 'owner' }, null))).toMatchObject({
            workingOrganizationId: null,
            permissions: []
        })
    })

    it('takes an uppercase organization id, and refuses a large body', async () => {
        const headers = {
            ...person({ [org]: 'member', [otherOrg]: 'owner' }, null),
            'content-type': 'application/json'
        }
        const chosen = await app.request(`${BASE}/api/v1/me/active-org`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ organizationId: otherOrg.toUpperCase() })
        })

        expect(await chosen.json()).toEqual({ activeOrganizationId: otherOrg })

        const large = await app.request(`${BASE}/api/v1/me/active-org`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ organizationId: 'x'.repeat(2000) })
        })
        expect(large.status).toBe(413)
    })
})
