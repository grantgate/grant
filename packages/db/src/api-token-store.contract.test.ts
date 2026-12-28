// SPDX-License-Identifier: Apache-2.0
// ApiTokenRepository contract (.plan/10 §6.5, 12 §7) and project lookup within an organization (09 D-09.7):
// the same scenarios on SQLite, D1 and Postgres.

import type { ApiTokenQuery, NewApiToken } from '@grantgate/core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import type { Store } from './store.ts'

const MINUTE = 60_000

describe.each(harnesses)('ApiTokenRepository on %s', (_name, make) => {
    let harness: Harness
    let store: Store
    let org: string
    let project: string

    beforeAll(async () => {
        harness = make()
        store = await harness.open()
    })

    afterAll(async () => {
        await store.close()
        await harness.dispose()
    })

    const scenario = (title: string, body: () => Promise<void>) =>
        it(title, async () => {
            org = ids.next()
            project = ids.next()
            await store.createProject({ id: project, orgId: org, slug: 'web', name: 'Web', now: clock.now() })
            await body()
        })

    const token = (overrides: Partial<NewApiToken> = {}): NewApiToken => {
        const id = ids.next()

        return {
            id,
            orgId: org,
            kind: 'ci',
            projectId: project,
            userId: null,
            name: 'release pipeline',
            prefix: 'grant_ci_7Hq2',
            last4: 'a1B2',
            hash: `hash-${id}`,
            scopes: ['release.create'],
            source: 'manual',
            expiresAt: new Date(clock.now().getTime() + 90 * 24 * 60 * MINUTE),
            createdBy: ids.next(),
            createdAt: clock.now(),
            ...overrides
        }
    }

    scenario('stores a token and finds it by its hash alone, as written', async () => {
        const input = token({ scopes: ['release.create', 'action.run'] })
        const { hash, ...record } = input

        await store.createApiToken(input)
        expect(await store.findApiTokenByHash(hash)).toEqual({
            ...record,
            lastUsedAt: null,
            lastUsedIp: null,
            revokedAt: null
        })
        expect(await store.findApiTokenByHash('no-such-hash')).toBeUndefined()
    })

    scenario('refuses a second token with the same hash, and a CI token without a project', async () => {
        const first = token()

        await store.createApiToken(first)
        await expect(store.createApiToken(token({ hash: first.hash }))).rejects.toThrow()
        await expect(store.createApiToken(token({ projectId: null }))).rejects.toThrow()
    })

    const page = (query: Partial<ApiTokenQuery> = {}) => ({ since: clock.now(), limit: 50, ...query })
    const idsOf = (rows: Array<{ id: string }>) => rows.map((row) => row.id)

    scenario('lists the organization’s tokens newest first, by project if asked', async () => {
        const other = ids.next()

        await store.createProject({ id: other, orgId: org, slug: 'app', name: 'App', now: clock.now() })
        const older = token()
        clock.advance(1000)
        const newer = token({ projectId: other })
        const elsewhere = token({ orgId: ids.next() })

        for (const each of [older, newer, elsewhere]) {
            await store.createApiToken(each)
        }

        expect(idsOf(await store.listApiTokens({ orgId: org }, page()))).toEqual([newer.id, older.id])
        expect(idsOf(await store.listApiTokens({ orgId: org }, page({ projectId: project })))).toEqual([
            older.id
        ])
        // Ids in upper case are the same ids on every dialect.
        expect(
            idsOf(
                await store.listApiTokens(
                    { orgId: org.toUpperCase() },
                    page({ projectId: project.toUpperCase() })
                )
            )
        ).toEqual([older.id])
        expect(await store.listApiTokens({ orgId: 'not-a-uuid' }, page())).toEqual([])
    })

    scenario('pages through tokens, including several made in the same instant', async () => {
        const made = [token(), token(), token()]

        clock.advance(1000)
        made.push(token())

        for (const each of made) {
            await store.createApiToken(each)
        }

        const all = idsOf(await store.listApiTokens({ orgId: org }, page()))
        const first = await store.listApiTokens({ orgId: org }, page({ limit: 2 }))
        const last = first.at(-1) as { createdAt: Date; id: string }
        const rest = await store.listApiTokens({ orgId: org }, page({ limit: 2, after: last }))

        expect(all).toHaveLength(4)
        expect([...idsOf(first), ...idsOf(rest)]).toEqual(all)
        expect(await store.listApiTokens({ orgId: org }, page({ limit: 2, after: rest.at(-1) }))).toEqual([])
    })

    scenario('leaves out tokens revoked or expired before the given time', async () => {
        const revoked = token()
        const expired = token({ expiresAt: new Date(clock.now().getTime() + MINUTE) })
        const live = token()

        for (const each of [revoked, expired, live]) {
            await store.createApiToken(each)
        }

        await store.revokeApiToken({ orgId: org }, revoked.id, clock.now())
        expect(idsOf(await store.listApiTokens({ orgId: org }, page())).sort()).toEqual(
            [revoked.id, expired.id, live.id].sort()
        )
        expect(
            idsOf(
                await store.listApiTokens(
                    { orgId: org },
                    page({ since: new Date(clock.now().getTime() + 2 * MINUTE) })
                )
            )
        ).toEqual([live.id])
    })

    scenario('revokes once, only in its own organization', async () => {
        const input = token()

        await store.createApiToken(input)
        expect(await store.revokeApiToken({ orgId: ids.next() }, input.id, clock.now())).toBeUndefined()
        expect(await store.revokeApiToken({ orgId: org }, 'not-a-uuid', clock.now())).toBeUndefined()
        expect(await store.revokeApiToken({ orgId: org }, input.id.toUpperCase(), clock.now())).toMatchObject(
            { id: input.id, revokedAt: clock.now() }
        )
        expect(await store.revokeApiToken({ orgId: org }, input.id, clock.now())).toBeUndefined()
        expect(await store.findApiTokenByHash(input.hash)).toMatchObject({ revokedAt: clock.now() })
    })

    scenario('records a use unless one was recorded since', async () => {
        const input = token()
        const at = clock.now()
        const later = new Date(at.getTime() + 30_000)

        await store.createApiToken(input)
        await store.touchApiToken(input.id, {
            at,
            ip: '198.51.100.7',
            since: new Date(at.getTime() - MINUTE)
        })
        await store.touchApiToken(input.id, {
            at: later,
            ip: '198.51.100.8',
            since: new Date(later.getTime() - MINUTE)
        })
        expect(await store.findApiTokenByHash(input.hash)).toMatchObject({
            lastUsedAt: at,
            lastUsedIp: '198.51.100.7'
        })

        const next = new Date(at.getTime() + MINUTE)
        await store.touchApiToken(input.id, { at: next, ip: null, since: new Date(next.getTime() - MINUTE) })
        expect(await store.findApiTokenByHash(input.hash)).toMatchObject({
            lastUsedAt: next,
            lastUsedIp: null
        })
    })

    scenario('finds a project of the organization by id or slug, never another organization’s', async () => {
        await store.createProject({ id: ids.next(), orgId: org, slug: 'app', name: 'App', now: clock.now() })
        await store.createProject({
            id: ids.next(),
            orgId: ids.next(),
            slug: 'web',
            name: 'Not ours',
            now: clock.now()
        })

        expect(await store.findProject(org, project)).toMatchObject({ id: project, slug: 'web' })
        expect(await store.findProject(org.toUpperCase(), project.toUpperCase())).toMatchObject({
            id: project
        })
        expect(await store.findProject(org, 'web')).toMatchObject({ id: project })
        expect(await store.findProject(ids.next(), 'web')).toBeUndefined()
        expect(await store.findProject(org, 'nope')).toBeUndefined()
        expect(await store.findProject('not-a-uuid', 'web')).toBeUndefined()
        await store.createProject({
            id: ids.next(),
            orgId: org,
            slug: 'zeta',
            name: 'Zeta',
            now: clock.now()
        })
        await store.createProject({
            id: ids.next(),
            orgId: org,
            slug: 'ui',
            name: 'ui kit',
            now: clock.now()
        })
        await store.createProject({
            id: ids.next(),
            orgId: org,
            slug: 'eclair',
            name: 'Éclair',
            now: clock.now()
        })
        await store.createProject({
            id: ids.next(),
            orgId: org,
            slug: 'web-2',
            name: 'Web 2',
            now: clock.now()
        })
        // By slug, byte by byte (`web` before `web-2`), on every dialect, a page at a time.
        const slugs = (rows: Array<{ slug: string }>) => rows.map((row) => row.slug)

        expect(slugs(await store.listProjects(org, { limit: 10 }))).toEqual([
            'app',
            'eclair',
            'ui',
            'web',
            'web-2',
            'zeta'
        ])
        expect(slugs(await store.listProjects(org, { limit: 2 }))).toEqual(['app', 'eclair'])
        expect(slugs(await store.listProjects(org, { limit: 2, after: 'eclair' }))).toEqual(['ui', 'web'])
        expect(slugs(await store.listProjects(org, { limit: 10, after: 'web-2' }))).toEqual(['zeta'])
        // No slug holds U+0000, which Postgres cannot compare: nothing follows it, on every dialect.
        expect(await store.listProjects(org, { limit: 10, after: 'a\u0000' })).toEqual([])
        expect(slugs(await store.listProjects(org.toUpperCase(), { limit: 10 }))).toHaveLength(6)
        expect(await store.listProjects(ids.next(), { limit: 10 })).toEqual([])
        expect(await store.listProjects('not-a-uuid', { limit: 10 })).toEqual([])
    })
})
