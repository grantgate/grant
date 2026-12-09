// SPDX-License-Identifier: Apache-2.0
// Projects and their configuration over HTTP (.plan/09 §13.3, 03 §19, 12 §17): the real SQLite store and
// checks, with Better Auth replaced by a fake whose session is whatever the session cookie names.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCHEMA_VERSION } from '@grantgate/config-model'
import { uuidv7Generator } from '@grantgate/core'
import { openSqlite, type Store } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from './app.ts'
import { fakeAuth, type Person } from './auth.fixtures.ts'
import type { ConfigEvent } from './project-config.ts'

const BASE = 'https://grant.test'
let now = new Date('2026-12-09T10:00:00Z')
const clock = { now: () => now }
const ids = uuidv7Generator(clock)

/** A project that needs no connection: releases come from CI, and a checklist ships them to staging. */
function documentOf(slug = 'web', change: (document: Record<string, any>) => void = () => {}) {
    const document: Record<string, any> = {
        schemaVersion: SCHEMA_VERSION,
        project: { slug, name: 'Web' },
        environments: [{ id: 'staging', name: 'Staging' }],
        releaseTypes: [
            {
                id: 'web',
                name: 'Web',
                detection: { sources: [{ kind: 'api' }] },
                matching: { tagPattern: { value: 'v*' } }
            }
        ],
        actions: [
            {
                id: 'ship',
                label: 'Ship',
                availability: { releaseTypes: ['web'], environments: ['staging'] },
                executor: { kind: 'manual.checklist' },
                result: { mode: 'manual' }
            }
        ]
    }

    change(document)
    return document
}

/** The same, with production protected: changing it needs someone else's approval (12 §17). */
const withProduction = (slug = 'web') =>
    documentOf(slug, (document) => {
        document.environments.push({
            id: 'production',
            name: 'Production',
            protected: true,
            policies: { approvals: { required: 1 } }
        })
        document.actions[0].availability.environments.push('production')
    })

describe('projects and their configuration over HTTP', () => {
    let dir: string
    let store: Store
    let app: ReturnType<typeof createApp>
    let people: Map<string, Person>
    let events: ConfigEvent[]
    const org = ids.next()

    const person = (role: string) => {
        const id = ids.next()

        people.set(id, { id, active: org, roles: { [org]: role } })
        return { id, headers: { cookie: `__Host-grant_session=${id}`, origin: BASE } }
    }

    beforeEach(() => {
        now = new Date('2026-12-09T10:00:00Z')
        dir = mkdtempSync(join(tmpdir(), 'grant-config-'))
        store = openSqlite(join(dir, 'grant.db'))
        people = new Map()
        events = []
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
                projects: { store, clock, ids, onConfigEvent: (event) => events.push(event) }
            }
        })
    })

    afterEach(async () => {
        await store.close()
        rmSync(dir, { recursive: true, force: true })
    })

    const call = (
        who: { headers: Record<string, string> },
        method: string,
        path: string,
        body?: unknown,
        headers: Record<string, string> = {}
    ) =>
        app.request(`${BASE}/api/v1/projects${path}`, {
            method,
            headers: { ...who.headers, 'content-type': 'application/json', ...headers },
            ...(body !== undefined && { body: JSON.stringify(body) })
        })

    const create = (who: { headers: Record<string, string> }, slug = 'web') =>
        call(who, 'POST', '', { slug, name: 'Web' })

    /** Writes the draft from scratch, or over the version given. */
    const write = (
        who: { headers: Record<string, string> },
        document: unknown,
        version?: number,
        ref = 'web'
    ) => call(who, 'PUT', `/${ref}/config/draft`, { document }, version ? { 'if-match': `"${version}"` } : {})

    /** Every document here has a warning: no channel gets cards (CFG-711). */
    const publish = (who: { headers: Record<string, string> }, version: number, acknowledgeWarnings = true) =>
        call(who, 'POST', '/web/config/publish', { acknowledgeWarnings }, { 'if-match': `"${version}"` })

    describe('POST /api/v1/projects', () => {
        it('creates an empty project for anyone who may, and refuses a taken or malformed slug', async () => {
            const member = person('member')
            const created = await create(member)

            expect(created.status).toBe(201)
            expect(await created.json()).toEqual({ id: expect.any(String), slug: 'web', name: 'Web' })
            expect((await call(member, 'GET', '')).status).toBe(200)

            const taken = await create(person('owner'))
            expect(taken.status).toBe(409)
            expect(await taken.json()).toMatchObject({ code: 'project.slug_taken' })

            for (const body of [{ slug: 'Web App', name: 'x' }, { slug: 'ok', name: '' }, { slug: 'ok' }]) {
                const refused = await call(member, 'POST', '', body)

                expect(refused.status).toBe(422)
                expect(await refused.json()).toMatchObject({ code: 'validation.failed' })
            }

            expect((await app.request(`${BASE}/api/v1/projects`, { method: 'POST' })).status).toBe(401)
        })
    })

    describe('the draft', () => {
        it('is written from scratch once, then only over the version the writer saw', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)

            const opened = await write(owner, { half: 'written' })
            expect(opened.status).toBe(201)
            expect(opened.headers.get('etag')).toBe('"1"')

            const blind = await write(admin, documentOf())
            expect(blind.status).toBe(428)
            expect(blind.headers.get('etag')).toBe('"1"')

            const saved = await write(admin, documentOf(), 1)
            expect(saved.status).toBe(200)
            expect(saved.headers.get('etag')).toBe('"2"')
            expect(await saved.json()).toMatchObject({ draftVersion: 2, editors: [owner.id, admin.id] })

            const stale = await write(owner, { lost: true }, 1)
            expect(stale.status).toBe(412)
            expect(await stale.json()).toMatchObject({ code: 'config.draft_conflict', draftVersion: 2 })

            const read = await call(owner, 'GET', '/web/config/draft')
            expect(read.headers.get('etag')).toBe('"2"')
            expect(await read.json()).toMatchObject({ status: 'draft', document: documentOf() })

            expect((await write(owner, {}, 7, 'nope')).status).toBe(404)
            expect(
                (await call(owner, 'PUT', '/web/config/draft', { document: {} }, { 'if-match': 'x' })).status
            ).toBe(400)
        })

        it('is discarded only at the version the caller saw', async () => {
            const owner = person('owner')
            await create(owner)
            await write(owner, documentOf())

            expect((await call(owner, 'DELETE', '/web/config/draft')).status).toBe(412)
            expect(
                (await call(owner, 'DELETE', '/web/config/draft', undefined, { 'if-match': '"1"' })).status
            ).toBe(204)
            expect(events).toMatchObject([{ type: 'config.draft_discarded' }])
            expect((await call(owner, 'GET', '/web/config/draft')).status).toBe(404)
        })

        it('is for those who configure the project: a member sees only what is published', async () => {
            const owner = person('owner')
            const member = person('member')
            await create(owner)
            await write(owner, documentOf())

            for (const [method, path] of [
                ['GET', '/web/config/draft'],
                ['PUT', '/web/config/draft'],
                ['DELETE', '/web/config/draft'],
                ['POST', '/web/config/validate'],
                ['POST', '/web/config/publish']
            ] as const) {
                const refused = await call(
                    member,
                    method,
                    path,
                    method === 'GET' ? undefined : { document: {} }
                )

                expect(refused.status, `${method} ${path}`).toBe(403)
                expect(await refused.json()).toMatchObject({ code: 'auth.forbidden' })
            }

            expect(await (await call(member, 'GET', '/web/config')).json()).toMatchObject({
                code: 'project.not_published'
            })
        })
    })

    describe('validate and publish', () => {
        it('checks the draft or a document, and says what publishing it would need', async () => {
            const owner = person('owner')
            await create(owner)
            await write(owner, { schemaVersion: SCHEMA_VERSION, project: { slug: 'web' } })

            const draft = (await (await call(owner, 'POST', '/web/config/validate')).json()) as {
                valid: boolean
                errors: unknown[]
            }
            expect(draft.valid).toBe(false)
            expect(draft.errors.length).toBeGreaterThan(0)

            expect(
                await (
                    await call(owner, 'POST', '/web/config/validate', { document: withProduction() })
                ).json()
            ).toMatchObject({
                valid: true,
                requiresApproval: true,
                summary: { touchesProtected: true }
            })
        })

        it('publishes a checked draft the caller has seen, and serves it', async () => {
            const owner = person('owner')
            await create(owner)
            await write(owner, documentOf())

            expect((await call(owner, 'POST', '/web/config/publish', {})).status).toBe(412)

            const published = await publish(owner, 1)
            expect(published.status).toBe(200)
            expect(await published.json()).toMatchObject({ status: 'published', number: 1 })
            expect(events.map((event) => event.type)).toEqual(['config.published'])

            const served = await call(person('member'), 'GET', '/web/config')
            expect(await served.json()).toMatchObject({
                number: 1,
                publishedBy: owner.id,
                document: { project: { slug: 'web', icon: 'box' } }
            })
            expect((await call(owner, 'GET', '/web/config/draft')).status).toBe(404)
        })

        it('refuses errors, and asks to acknowledge warnings first', async () => {
            const owner = person('owner')
            await create(owner)
            await write(
                owner,
                documentOf('web', (document) => (document.actions[0].availability.releaseTypes = ['app']))
            )

            const invalid = await publish(owner, 1)
            expect(invalid.status).toBe(422)
            expect(await invalid.json()).toMatchObject({
                code: 'config.invalid',
                errors: [expect.objectContaining({ path: 'actions[ship].availability.releaseTypes[0]' })]
            })

            // An environment no action uses is a warning (CFG-704).
            await write(
                owner,
                documentOf('web', (document) => document.environments.push({ id: 'qa', name: 'QA' })),
                1
            )

            const warned = await publish(owner, 2, false)
            expect(warned.status).toBe(422)
            expect(await warned.json()).toMatchObject({
                code: 'config.unacknowledged_warnings',
                warnings: expect.arrayContaining([
                    expect.objectContaining({ code: 'CFG-704', path: 'environments[qa]' })
                ])
            })
            expect((await call(owner, 'POST', '/web/config/publish', {}, { 'if-match': '"2"' })).status).toBe(
                422
            )
            expect((await publish(owner, 2)).status).toBe(200)
        })

        it('renames the project with the document, unless another project has that slug', async () => {
            const owner = person('owner')
            await create(owner)
            await create(owner, 'shop')
            await write(owner, documentOf('shop'))

            const taken = await publish(owner, 1)
            expect(taken.status).toBe(409)
            expect(await taken.json()).toMatchObject({ code: 'project.slug_taken' })

            await write(owner, documentOf('storefront'), 1)
            expect((await publish(owner, 2)).status).toBe(200)
            expect((await call(owner, 'GET', '/storefront/config')).status).toBe(200)
        })
    })

    describe('approval of protected changes', () => {
        it('holds a protected change for someone else who can publish', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            await write(owner, withProduction())

            const submitted = await publish(owner, 1)
            expect(submitted.status).toBe(202)
            const { revisionId } = (await submitted.json()) as { revisionId: string }

            // Frozen while it waits.
            expect((await write(owner, documentOf(), 1)).status).toBe(409)
            expect((await publish(owner, 1)).status).toBe(409)

            const own = await call(owner, 'POST', `/web/config/revisions/${revisionId}/approve`)
            expect(own.status).toBe(403)
            expect(await own.json()).toMatchObject({ code: 'approval.self_approval' })
            expect(
                (await call(person('member'), 'POST', `/web/config/revisions/${revisionId}/approve`)).status
            ).toBe(403)

            const approved = await call(admin, 'POST', `/web/config/revisions/${revisionId}/approve`)
            expect(approved.status).toBe(200)
            expect(await approved.json()).toMatchObject({ status: 'published', number: 1 })
            expect(await (await call(owner, 'GET', '/web/config')).json()).toMatchObject({
                publishedBy: admin.id
            })
            expect(events.map((event) => event.type)).toEqual(['config.submitted', 'config.approved'])
        })

        it('does not let someone who edited the revision approve it, even after another submitted it', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            await write(owner, documentOf())
            await write(admin, withProduction(), 1)

            const { revisionId } = (await (await publish(owner, 2)).json()) as { revisionId: string }

            expect((await call(admin, 'POST', `/web/config/revisions/${revisionId}/approve`)).status).toBe(
                403
            )
        })

        it('sends a rejected revision back to draft, with the reason', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            await write(owner, withProduction())
            const { revisionId } = (await (await publish(owner, 1)).json()) as { revisionId: string }

            expect((await call(admin, 'POST', `/web/config/revisions/${revisionId}/reject`, {})).status).toBe(
                422
            )

            const rejected = await call(admin, 'POST', `/web/config/revisions/${revisionId}/reject`, {
                reason: 'Production needs two approvals'
            })
            expect(rejected.status).toBe(200)
            expect(events.at(-1)).toMatchObject({
                type: 'config.rejected',
                reason: 'Production needs two approvals'
            })
            expect(await (await call(owner, 'GET', '/web/config/draft')).json()).toMatchObject({
                status: 'draft',
                draftVersion: 2
            })
            expect((await call(admin, 'POST', `/web/config/revisions/${revisionId}/approve`)).status).toBe(
                404
            )
        })
    })
})
