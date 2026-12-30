// SPDX-License-Identifier: Apache-2.0
// Opening a chat link (`GET /api/v1/links/{token}`): the real SQLite store, with Better Auth replaced by a
// fake whose session is whatever the session cookie names.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { uuidv7Generator } from '@grantgate/core'
import { openSqlite, type Store } from '@grantgate/db'
import { untold } from '@grantgate/words/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeAuth, type Person } from './auth.fixtures.ts'
import { publishConfig, readyRelease, ship } from './link.fixtures.ts'
import { createLinkTokens, LINK_TTL_MS } from './link-token.ts'
import { createDescribedApp } from './openapi.fixtures.ts'

const BASE = 'https://grant.test'
let now = new Date('2026-12-10T10:00:00Z')
const clock = { now: () => now }
const ids = uuidv7Generator(clock)
const tokens = createLinkTokens({ masterKeys: [Buffer.alloc(32, 7).toString('base64')], clock, ids })
const json = async (response: Response) => (await response.json()) as Record<string, unknown>

describe('opening a chat link', () => {
    let dir: string
    let store: Store
    let people: Map<string, Person>
    let projectId: string
    let releaseId: string
    let revisionId: string
    const orgId = ids.next()
    const elsewhere = ids.next()

    const person = (
        organizations: string[] = [orgId],
        active: string | null = organizations[0] as string
    ) => {
        const id = ids.next()

        people.set(id, { id, active, roles: Object.fromEntries(organizations.map((org) => [org, 'member'])) })
        return { id, headers: { cookie: `__Host-grant_session=${id}` } }
    }

    const app = (reads: Partial<Store> = {}, log?: { error(fields: object, message: string): void }) =>
        createDescribedApp({
            version: '0.0.0-test',
            baseUrl: BASE,
            ...(log && { log }),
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
                links: { store: { ...store, ...reads }, tokens }
            }
        })

    const fixture = () => ({ store, ids, now, orgId, projectId })
    const link = (patch: Partial<Parameters<typeof tokens.sign>[0]> = {}) =>
        tokens.sign({
            orgId,
            projectId,
            releaseId,
            releaseRevision: 1,
            actionId: 'ship',
            environmentId: 'production',
            ...patch
        })
    const open = async (token: string, headers: Record<string, string>, reads?: Partial<Store>) => {
        const response = await app(reads).request(`${BASE}/api/v1/links/${token}`, { headers })
        // Why a link does not open is read in the page's language. What the sign-in refuses a page's headers
        // with has no id yet.
        const paged = 'x-grant-viewer' in headers || 'x-grant-organization' in headers
        if ([404, 409, 410].includes(response.status) && !paged) {
            const body = (await response.clone().json()) as { title: string }
            expect(untold(body)).toEqual([])
        }
        return response
    }
    const rows = (table: string) =>
        // biome-ignore lint/suspicious/noExplicitAny: the store exposes its database as unknown.
        (store.authDatabase.db as any).$client.prepare(`SELECT count(*) AS n FROM ${table}`).get().n
    const confidential = (response: Response) => {
        expect(response.headers.get('cache-control')).toBe('no-store')
        expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    }

    beforeEach(async () => {
        now = new Date('2026-12-10T10:00:00Z')
        dir = mkdtempSync(join(tmpdir(), 'grant-links-'))
        store = openSqlite(join(dir, 'grant.db'))
        people = new Map()
        projectId = ids.next()
        await store.createProject({ id: projectId, orgId, slug: 'web', name: 'Web', now })
        revisionId = await publishConfig(fixture(), null)
        releaseId = await readyRelease(fixture(), revisionId)
    })

    afterEach(async () => {
        await store.close()
        rmSync(dir, { recursive: true, force: true })
    })

    it('shows what would be confirmed, and who would be recorded as asking', async () => {
        const member = person()
        const { token, link: signed } = link()
        const response = await open(token, member.headers)

        expect(response.status).toBe(200)
        confidential(response)
        expect(await response.json()).toEqual({
            link: { id: signed.id, expiresAt: signed.expiresAt.toISOString() },
            organizationId: orgId,
            requester: { id: member.id, name: 'A', email: 'a@acme.test' },
            project: { id: projectId, slug: 'web', name: 'Web' },
            release: {
                id: releaseId,
                tag: 'v1.2.0',
                version: '1.2.0',
                type: 'web',
                status: 'ready',
                revision: 1
            },
            pressedRevision: 1,
            configRevisionId: revisionId,
            action: { id: 'ship', label: 'Ship', style: 'primary', inputs: [] },
            environment: { id: 'production', name: 'Production', protected: true, color: 'yellow' },
            outdated: null
        })
    })

    it('describes the fields to fill in, without what only the server can work out', async () => {
        const choices = [{ value: 'eu', label: 'Europe' }]

        await publishConfig(fixture(), revisionId, [
            {
                ...ship,
                inputs: [
                    {
                        key: 'notes',
                        label: 'Notes',
                        type: 'textarea',
                        help: 'What changed.',
                        default: 'none'
                    },
                    {
                        key: 'region',
                        label: 'Region',
                        type: 'select',
                        required: true,
                        options: { static: choices }
                    },
                    { key: 'ticket', label: 'Ticket', type: 'text', default: { expr: 'release.tag' } },
                    { key: 'extra', label: 'Extra', type: 'number', default: 2, visibleWhen: 'true' },
                    { key: 'token', label: 'Token', type: 'secret', default: 'typed-into-the-config' },
                    {
                        key: 'team',
                        label: 'Team',
                        type: 'select',
                        options: {
                            remote: {
                                url: 'https://api.acme.test/teams',
                                itemsPath: 'items',
                                valueField: 'id',
                                labelField: 'name'
                            }
                        }
                    }
                ]
            }
        ])
        const { action } = await json(await open(link().token, person().headers))
        const field = {
            help: '',
            required: false,
            conditional: false,
            supported: true,
            default: null,
            options: []
        }

        expect((action as { inputs: unknown[] }).inputs).toEqual([
            {
                ...field,
                key: 'notes',
                label: 'Notes',
                type: 'textarea',
                help: 'What changed.',
                default: 'none'
            },
            { ...field, key: 'region', label: 'Region', type: 'select', required: true, options: choices },
            { ...field, key: 'ticket', label: 'Ticket', type: 'text' },
            { ...field, key: 'extra', label: 'Extra', type: 'number', conditional: true },
            { ...field, key: 'token', label: 'Token', type: 'secret', supported: false },
            { ...field, key: 'team', label: 'Team', type: 'select', supported: false }
        ])
    })

    it('starts nothing, however often it is opened or prefetched', async () => {
        const member = person()
        const { token } = link()

        for (const method of ['GET', 'HEAD', 'GET']) {
            await app().request(`${BASE}/api/v1/links/${token}`, {
                method,
                headers: { ...member.headers, purpose: 'prefetch' }
            })
        }

        expect([rows('run'), rows('job')]).toEqual([0, 0])
    })

    it('needs a session', async () => {
        const response = await open(link().token, {})

        expect(response.status).toBe(401)
        confidential(response)
    })

    it('gives one answer to a wrong, altered, expired or foreign link', async () => {
        const stranger = person([elsewhere])
        const member = person()
        const { token } = link()
        const old = link().token
        const answers: unknown[] = []
        const ask = async (value: string, headers: Record<string, string>) => {
            const response = await open(value, headers)

            expect(response.status).toBe(404)
            confidential(response)
            answers.push(await response.json())
        }

        await ask(token, stranger.headers)
        await ask(`${token}x`, stranger.headers)
        await ask('nothing', stranger.headers)
        await ask(`${token}x`, member.headers)
        await ask(link({ projectId: ids.next() }).token, member.headers)
        now = new Date(now.getTime() + LINK_TTL_MS)
        await ask(old, stranger.headers)

        expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1)
        expect(answers[0]).toMatchObject({ code: 'link.invalid', instance: '/api/v1/links' })
    })

    it('tells a member of the organization that their link has ended', async () => {
        const member = person()
        const { token } = link()

        now = new Date(now.getTime() + LINK_TTL_MS)
        const response = await open(token, member.headers)

        expect(response.status).toBe(410)
        expect(await json(response)).toMatchObject({ code: 'link.expired' })
    })

    it('asks a member working elsewhere to choose the link’s organization', async () => {
        const member = person([elsewhere, orgId], elsewhere)
        const response = await open(link().token, member.headers)

        expect(response.status).toBe(409)
        expect(await json(response)).toMatchObject({
            code: 'auth.organization_changed',
            organizationId: orgId,
            instance: '/api/v1/links'
        })
    })

    it('says when the release moved on since the button was made', async () => {
        // biome-ignore lint/suspicious/noExplicitAny: the store exposes its database as unknown.
        ;(store.authDatabase.db as any).$client.prepare('UPDATE release SET revision = 2').run()
        const answer = await json(await open(link().token, person().headers))

        expect(answer).toMatchObject({
            outdated: 'release_changed',
            pressedRevision: 1,
            release: { revision: 2 }
        })
    })

    it('says when the project was archived since, before anything else about the card', async () => {
        await store.setProjectArchived(orgId, projectId, true, now)
        await publishConfig(fixture(), revisionId, [{ ...ship, id: 'other' }])

        const answer = await json(await open(link().token, person().headers))

        expect(answer).toMatchObject({ outdated: 'project_archived' })
    })

    it('says when the action is no longer offered for the release', async () => {
        await publishConfig(fixture(), revisionId, [{ ...ship, id: 'other' }])
        const answer = await json(await open(link().token, person().headers))

        expect(answer).toMatchObject({ outdated: 'action_unavailable', action: null })
    })

    it('says when there is no such release any more', async () => {
        const response = await open(link({ releaseId: ids.next() }).token, person().headers)

        expect(response.status).toBe(404)
        expect(await json(response)).toMatchObject({ code: 'not_found' })
    })

    it('keeps the link out of the log of a request that fails', async () => {
        const error = vi.fn()
        const { token } = link()
        const response = await app(
            {
                getReleaseSummary: async () => {
                    throw new Error('the database is away')
                }
            },
            { error }
        ).request(`${BASE}/api/v1/links/${token}`, { headers: person().headers })

        expect(response.status).toBe(500)
        confidential(response)
        expect(error).toHaveBeenCalledWith(
            expect.objectContaining({ route: '/api/v1/links/:token' }),
            expect.any(String)
        )
        expect(JSON.stringify(error.mock.calls)).not.toContain(token)
    })

    it('serves the confirm page itself so that the link is neither kept nor passed on', async () => {
        const served = app()

        // Stands in for the dashboard's files, which main.ts serves after the API routes.
        served.get('*', (c) => c.html('<!doctype html>'))
        confidential(await served.request(`${BASE}/l/${link().token}`))
        confidential(await served.request(`${BASE}/invitations/${ids.next()}`))
        // A provider's failed sign-in comes back with the link to return to.
        confidential(await served.request(`${BASE}/login?next=%2Fl%2F${link().token}&error=no_code`))
        expect((await served.request(`${BASE}/projects`)).headers.get('referrer-policy')).toBeNull()
    })

    // A new session of someone in several organizations works in none until one is chosen.
    it('asks a member who is working in no organization to choose the link’s', async () => {
        const member = person([elsewhere, orgId], null)

        for (const passed of [0, LINK_TTL_MS]) {
            const { token } = link()

            now = new Date(now.getTime() + passed)
            const response = await open(token, member.headers)

            expect(response.status).toBe(409)
            confidential(response)
            expect(await response.json()).toMatchObject({
                code: 'auth.organization_changed',
                organizationId: orgId
            })
        }
    })

    it('tells someone who is in no organization of the link’s nothing about it', async () => {
        const stranger = person([elsewhere, ids.next()], null)
        const answers = new Set<string>()

        for (const token of [link().token, 'not-a-link', `${link().token}x`]) {
            const response = await open(token, stranger.headers)

            expect(response.status).toBe(403)
            answers.add(await response.text())
        }

        expect(answers.size).toBe(1)
        expect([...answers][0]).toContain('auth.no_organization')
        expect([...answers][0]).not.toContain(orgId)
    })

    it.each<[string, number, () => Record<string, string>]>([
        ['signed out', 401, () => ({})],
        ['in no organization', 403, () => person([]).headers],
        ['signed in as someone else', 409, () => ({ ...person().headers, 'x-grant-viewer': ids.next() })],
        ['working elsewhere', 409, () => ({ ...person().headers, 'x-grant-organization': elsewhere })]
    ])('names no link in the answer to someone %s', async (_, status, headers) => {
        const { token } = link()
        const response = await open(token, headers())
        const body = await response.text()

        expect(response.status).toBe(status)
        confidential(response)
        expect(JSON.parse(body)).toMatchObject({ instance: '/api/v1/links' })
        expect(body).not.toContain(token)
    })

    it('names no link when a request is refused before the route, or fails in it', async () => {
        const { token } = link()
        const written: object[] = []
        const log = { error: (fields: object) => void written.push(fields) }
        const forged = await app().request(`${BASE}/api/v1/links/${token}`, {
            method: 'POST',
            headers: { ...person().headers, origin: 'https://elsewhere.test' }
        })
        const failed = await app(
            {
                getReleaseSummary: async () => {
                    throw new Error('the database is away')
                }
            },
            log
        ).request(`${BASE}/api/v1/links/${token}`, { headers: person().headers })

        expect([forged.status, failed.status]).toEqual([403, 500])

        for (const response of [forged, failed]) {
            const body = await response.text()

            expect(JSON.parse(body)).toMatchObject({ instance: '/api/v1/links' })
            expect(body).not.toContain(token)
        }

        expect(written).toHaveLength(1)
        expect(JSON.stringify(written)).not.toContain(token)
    })
})
