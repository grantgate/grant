// SPDX-License-Identifier: Apache-2.0
// Projects and their configuration over HTTP (.plan/09 §13.3, 03 §19, 12 §17): the real SQLite store and
// checks, with Better Auth replaced by a fake whose session is whatever the session cookie names.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SESSION } from '@grantgate/auth'
import {
    diffConfig,
    documentHash,
    parseConfig,
    projectConfig,
    SCHEMA_VERSION,
    summarizeChanges
} from '@grantgate/config-model'
import { uuidv7Generator } from '@grantgate/core'
import { openSqlite, type RevisionRow, type Store } from '@grantgate/db'
import { untold } from '@grantgate/words/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ErrorLog } from './app-error.ts'
import { fakeAuth, type Person, seatMember } from './auth.fixtures.ts'
import { createDescribedApp as createApp } from './openapi.fixtures.ts'
import { CHECK_CONTEXT, type ConfigEvent } from './project-config.ts'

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
    let projectEvents: string[]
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
        projectEvents = []
        app = build()
    })

    /** The app, with some store methods replaced to reach answers only a race produces. */
    function build(overrides: Partial<Store> = {}, cacheControl?: string, log?: ErrorLog) {
        const auth = fakeAuth(people, () => now)
        const getSession = auth.getSession
        return createApp({
            version: '0.0.0-test',
            baseUrl: BASE,
            log,
            identity: {
                auth: {
                    ...auth,
                    async getSession(headers) {
                        const result = await getSession(headers)
                        if (cacheControl) result.headers.set('cache-control', cacheControl)
                        return result
                    }
                },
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
                projects: {
                    store: new Proxy(store, {
                        get: (target, key) =>
                            key in overrides ? overrides[key as keyof Store] : target[key as keyof Store]
                    }),
                    clock,
                    ids,
                    onConfigEvent: (event) => events.push(event),
                    onProjectEvent: (event) => projectEvents.push(event.type)
                }
            }
        })
    }

    afterEach(async () => {
        await store.close()
        rmSync(dir, { recursive: true, force: true })
    })

    const call = async (
        who: { headers: Record<string, string> },
        method: string,
        path: string,
        body?: unknown,
        headers: Record<string, string> = {}
    ) => {
        const response = await app.request(`${BASE}/api/v1/projects${path}`, {
            method,
            headers: { ...who.headers, 'content-type': 'application/json', ...headers },
            ...(body !== undefined && { body: JSON.stringify(body) })
        })
        // Whatever any of these tests is refused with words is told nothing its English does not say.
        if (response.status >= 202 && response.status !== 204 && response.status !== 304) {
            const told = (await response.clone().json()) as Parameters<typeof untold>[0]

            if (told.words) expect([told.words, untold(told)]).toEqual([told.words, []])
        }

        return response
    }

    /** Creating a project takes a membership in the database, not only in the session. */
    const create = (who: { id?: string; headers: Record<string, string> }, slug = 'web') => {
        const role = who.id && people.get(who.id)?.roles[org]

        if (who.id && role) seatMember(store, { id: ids.next(), userId: who.id, organizationId: org, role })
        return call(who, 'POST', '', { slug, name: 'Web' })
    }

    type Who = { id?: string; headers: Record<string, string> }

    /** Writes the draft over the ETag given, or opens one on the published revision named (none by default). */
    const write = (
        who: Who,
        document: unknown,
        etag?: string | null,
        ref = 'web',
        base: string | null = null
    ) =>
        call(
            who,
            'PUT',
            `/${ref}/config/draft`,
            etag ? { document } : { document, baseRevisionId: base },
            etag ? { 'if-match': etag } : {}
        )

    /** The ETag of the open draft, as the caller reads it. */
    const tagOf = async (who: Who) =>
        (await call(who, 'GET', '/web/config/draft')).headers.get('etag') as string

    /** Every document here has a warning: no channel gets cards (CFG-711). */
    const publish = (who: Who, etag: string, acknowledgeWarnings = true) =>
        call(who, 'POST', '/web/config/publish', { acknowledgeWarnings }, { 'if-match': etag })

    const decide = (
        who: Who,
        revisionId: string,
        decision: 'approve' | 'reject',
        etag?: string,
        body: unknown = {}
    ) =>
        call(
            who,
            'POST',
            `/web/config/revisions/${revisionId}/${decision}`,
            body,
            etag ? { 'if-match': etag } : {}
        )

    /** Writes a document as a new draft and submits it; answers the pending revision and its ETag. */
    async function submit(who: Who, document: unknown) {
        await write(who, document, (await call(who, 'GET', '/web/config/draft')).headers.get('etag'))
        const submitted = await publish(who, await tagOf(who))

        expect(submitted.status).toBe(202)
        return { ...((await submitted.json()) as { revisionId: string }), etag: await tagOf(who) }
    }

    const named = (name: string) =>
        documentOf('web', (document) => {
            document.project.name = name
        })

    /** Publishes a document over the revision named; answers the new one's id. */
    async function published(who: Who, document: unknown, base: string | null) {
        expect((await write(who, document, undefined, 'web', base)).status).toBe(201)
        const response = await publish(who, await tagOf(who))
        expect(response.status).toBe(200)
        return ((await response.json()) as { revisionId: string }).revisionId
    }

    const codeOf = async (response: Response) => ((await response.json()) as { code: string }).code

    describe('warnings about the members there are', () => {
        /** Gives a signed-in person the organization membership and verified email a run is judged by. */
        function seat(who: { id: string }, role: string, email = `${who.id}@acme.test`) {
            // biome-ignore lint/suspicious/noExplicitAny: Store exposes the dialect's auth database as unknown.
            const db = store.authDatabase.db as any
            const insert = (table: string, values: object) =>
                db.insert(store.authDatabase.schema[table]).values(values).onConflictDoNothing().run()
            const at = now

            insert('auth_organization', { id: org, name: 'Acme', slug: org, createdAt: at })
            insert('auth_user', {
                id: who.id,
                name: 'A',
                email,
                emailVerified: true,
                createdAt: at,
                updatedAt: at
            })
            insert('auth_member', {
                id: ids.next(),
                organizationId: org,
                userId: who.id,
                role,
                createdAt: at
            })
        }

        const members = async (response: Response) =>
            ((await response.json()) as { warnings: { code: string; message: string }[] }).warnings.filter(
                ({ code }) => code === 'CFG-700' || code === 'CFG-713'
            )

        it('says who is missing from a draft and a publish, as the members are now', async () => {
            const owner = person('owner')
            seat(owner, 'owner')
            await create(owner)
            await write(owner, withProduction())
            const check = () => call(owner, 'POST', '/web/config/validate')

            // Alone, the owner can run it, and nobody else is there to approve the run in production.
            expect(await members(await check())).toEqual([
                expect.objectContaining({
                    code: 'CFG-713',
                    message: expect.stringContaining('needs 1 approval in `production` but only 0 members')
                })
            ])
            const refused = await publish(owner, await tagOf(owner), false)

            expect(refused.status).toBe(422)
            expect(await members(refused)).toEqual([expect.objectContaining({ code: 'CFG-713' })])

            seat(person('admin'), 'admin')
            expect(await members(await check())).toEqual([])
        })

        it('says nobody can run an action its run list leaves to no member', async () => {
            const owner = person('owner')
            seat(owner, 'owner', 'ann@acme.test')
            await create(owner)
            const listed = (email: string) =>
                documentOf('web', (document) => {
                    document.actions[0].guards = { run: { users: [email] } }
                })
            const check = (document: unknown) => call(owner, 'POST', '/web/config/validate', { document })

            expect(await members(await check(listed('bea@acme.test')))).toEqual([
                expect.objectContaining({ code: 'CFG-700' })
            ])
            expect(await members(await check(listed('ann@acme.test')))).toEqual([])
        })

        it.each([
            ['members', 'listApprovalCandidates'],
            ['connections', 'listConnectionKinds']
        ] as const)(
            'changes nothing when the %s cannot be read, and says to try again',
            async (what, method) => {
                const owner = person('owner')
                const admin = person('admin')
                seat(owner, 'owner')
                seat(admin, 'admin')
                await create(owner)
                const { revisionId, etag } = await submit(owner, withProduction())
                const logged: string[] = []
                app = build(
                    {
                        [method]: async () => {
                            throw new Error('SELECT role FROM the-test')
                        }
                    },
                    undefined,
                    { error: (fields, message) => logged.push(`${JSON.stringify(fields)} ${message}`) }
                )
                const unread = {
                    code: `config.${what}_unavailable`,
                    detail: `Nothing was changed. Try again after the store of ${what} is available.`
                }

                for (const response of [
                    await call(owner, 'POST', '/web/config/validate'),
                    await decide(admin, revisionId, 'approve', etag, { acknowledgeWarnings: true })
                ]) {
                    expect(response.status).toBe(503)
                    expect(await response.json()).toMatchObject(unread)
                }
                await create(owner, 'fresh')
                await write(owner, documentOf('fresh'), undefined, 'fresh')
                const draft = await call(owner, 'GET', '/fresh/config/draft')
                const refused = await call(
                    owner,
                    'POST',
                    '/fresh/config/publish',
                    { acknowledgeWarnings: true },
                    { 'if-match': draft.headers.get('etag') as string }
                )

                expect(refused.status).toBe(503)
                expect(await refused.json()).toMatchObject(unread)
                expect((await call(owner, 'GET', '/fresh/config')).status).toBe(404)
                expect(logged).toHaveLength(3)
                expect(logged.join()).toContain(`the ${what} to check a project with could not be read`)
                expect(logged.join()).not.toContain('the-test')
            }
        )

        it('asks again when another publisher approves', async () => {
            const owner = person('owner')
            const admin = person('admin')
            seat(owner, 'owner')
            seat(admin, 'admin')
            await create(owner)
            const two = withProduction()
            two.environments[1].policies.approvals.required = 2
            const { revisionId, etag } = await submit(owner, two)

            const unread = await decide(admin, revisionId, 'approve', etag)

            expect(unread.status).toBe(422)
            expect(await members(unread)).toEqual([
                expect.objectContaining({
                    code: 'CFG-713',
                    message: expect.stringContaining(
                        'needs 2 approvals in `production` but only 1 member can'
                    )
                })
            ])
        })
    })

    describe('POST /api/v1/projects', () => {
        it('creates an empty project for anyone who may, and refuses a taken or malformed slug', async () => {
            const member = person('member')
            const created = await create(member)

            expect(created.status).toBe(201)
            expect(await created.json()).toEqual({ id: expect.any(String), slug: 'web', name: 'Web' })
            expect((await call(member, 'GET', '')).status).toBe(200)

            // A role Grant does not know gives nothing.
            const guest = person('member')
            people.set(guest.id, { ...(people.get(guest.id) as Person), roles: { [org]: 'guest' } })
            expect(await (await create(guest)).json()).toMatchObject({
                words: { id: 'auth.forbidden.create_project' }
            })

            const taken = await create(person('owner'))
            expect(taken.status).toBe(409)
            expect(await taken.json()).toMatchObject({
                code: 'project.slug_taken',
                words: { id: 'project.slug_taken.create', params: { slug: 'web' } }
            })
            const huge = await call(member, 'POST', '', { slug: 'a'.repeat(5_000), name: 'x' })
            expect(await huge.json()).toMatchObject({ words: { id: 'request.too_large.project_new' } })

            for (const body of [{ slug: 'Web App', name: 'x' }, { slug: 'ok', name: '' }, { slug: 'ok' }]) {
                const refused = await call(member, 'POST', '', body)

                expect(refused.status).toBe(422)
                expect(await refused.json()).toMatchObject({
                    code: 'validation.failed',
                    words: { id: 'validation.failed.project' }
                })
            }

            expect((await app.request(`${BASE}/api/v1/projects`, { method: 'POST' })).status).toBe(401)
        })
    })

    it('tells any member what the organization holds every configuration to', async () => {
        const owner = person('owner')
        await create(owner)

        const response = await call(person('member'), 'GET', '/web/config/guardrails')

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({
            minApprovalsOnProtected: 1,
            preventSelfApprovalOnProtected: true,
            requireApprovalForProtectedScope: true
        })
        expect((await call(owner, 'GET', '/other/config/guardrails')).status).toBe(404)
        expect((await call({ headers: {} }, 'GET', '/web/config/guardrails')).status).toBe(401)
    })

    describe('the draft', () => {
        // The dashboard offers its editor and its export by the same roles: these say what the server allows.
        it.each([
            ['builder', [404, 201, 200, 200]],
            ['project_admin', [404, 201, 200, 200]],
            ['deployer', [403, 403, 403, 403]]
        ] as const)(
            'judges a member of the organization by their %s role in the project',
            async (role, expected) => {
                const owner = person('owner')
                const member = person('member')
                await create(owner)
                app = build({
                    projectRolesOf: async (_scope, _project, user) => (user === member.id ? [role] : [])
                })
                // 404 to who may read it: nobody has written a draft yet.
                const read = await call(member, 'GET', '/web/config/draft')
                const written = await write(member, documentOf())
                const published = await publish(member, written.headers.get('etag') ?? '"none.1"')
                const exported = await call(member, 'POST', '/web/export', {
                    kind: 'grant.project',
                    choices: {}
                })

                expect([read.status, written.status, published.status, exported.status]).toEqual(expected)
            }
        )

        it('is written from scratch once, then only over the ETag the writer read', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)

            const opened = await write(owner, { half: 'written' })
            expect(opened.status).toBe(201)
            const first = opened.headers.get('etag') as string
            const { id } = (await opened.json()) as { id: string }
            expect(first).toBe(`"${id}.1"`)

            const blind = await write(admin, documentOf())
            expect(blind.status).toBe(428)
            expect(blind.headers.get('etag')).toBe(first)

            const saved = await write(admin, documentOf(), first)
            expect(saved.status).toBe(200)
            expect(saved.headers.get('etag')).toBe(`"${id}.2"`)
            expect(await saved.json()).toMatchObject({ draftVersion: 2, editors: [owner.id, admin.id] })

            const stale = await write(owner, { lost: true }, first)
            expect(stale.status).toBe(412)
            expect(await stale.json()).toMatchObject({ code: 'config.draft_conflict', draftVersion: 2 })

            const read = await call(owner, 'GET', '/web/config/draft')
            expect(read.headers.get('etag')).toBe(`"${id}.2"`)
            expect(await read.json()).toMatchObject({ status: 'draft', document: documentOf() })

            expect((await write(owner, {}, first, 'nope')).status).toBe(404)
            for (const bad of ['"2"', 'x', `"${id}"`]) {
                expect((await write(owner, {}, bad)).status, bad).toBe(400)
            }
        })

        it('never lets an ETag of a draft that is gone act on the next one, which starts at version 1 again', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)

            const old = (await write(owner, documentOf())).headers.get('etag') as string
            expect(
                (await call(admin, 'DELETE', '/web/config/draft', undefined, { 'if-match': old })).status
            ).toBe(204)

            const fresh = (
                await write(
                    admin,
                    documentOf('web', (d) => (d.project.name = 'Admin'))
                )
            ).headers.get('etag')
            expect(fresh).not.toBe(old)
            expect(fresh?.endsWith('.1"')).toBe(true)

            for (const [method, path, body] of [
                ['PUT', '/web/config/draft', { document: { lost: true } }],
                ['DELETE', '/web/config/draft', undefined],
                ['POST', '/web/config/publish', { acknowledgeWarnings: true }]
            ] as const) {
                const refused = await call(owner, method, path, body, { 'if-match': old })

                expect(refused.status, `${method} ${path}`).toBe(412)
            }

            expect(await (await call(owner, 'GET', '/web/config/draft')).json()).toMatchObject({
                document: { project: { name: 'Admin' } }
            })
        })

        /** The writes that name the draft by its ETag, and what each is told of one that is not open. */
        const writes = [
            ['PUT', '/web/config/draft', { document: {} }],
            ['DELETE', '/web/config/draft', undefined],
            ['POST', '/web/config/publish', {}]
        ] as const
        type Told = { code: string; detail: string; draftVersion?: number }

        /** A discarded draft's ETag and a published one's, in a project with no draft open. */
        async function closedDrafts(owner: Who) {
            await create(owner)
            const discarded = (await write(owner, documentOf())).headers.get('etag') as string
            await call(owner, 'DELETE', '/web/config/draft', undefined, { 'if-match': discarded })
            const published = (await write(owner, documentOf())).headers.get('etag') as string
            expect((await publish(owner, published)).status).toBe(200)

            return { discarded, published }
        }

        it('says whether the draft that is gone was discarded or published, to every write on it', async () => {
            const owner = person('owner')
            const tags = await closedDrafts(owner)

            for (const [method, path, body] of writes) {
                for (const what of ['discarded', 'published'] as const) {
                    const refused = await call(owner, method, path, body, { 'if-match': tags[what] })
                    const at = `${method} ${path} ${what}`

                    expect(refused.status, at).toBe(412)
                    expect(refused.headers.get('etag'), at).toBeNull()
                    const told = (await refused.json()) as Told
                    expect(told.code, at).toBe(`config.draft_${what}`)
                    expect(told.detail, at).toContain(`was ${what}`)
                    expect(told.draftVersion, at).toBeUndefined()
                }
            }
            expect((await call(owner, 'GET', '/web/config/draft')).status).toBe(404)
        })

        it('says the same when another draft has been opened since, with the ETag of that one', async () => {
            const owner = person('owner')
            const tags = await closedDrafts(owner)
            const first = (await store.findProject(org, 'web'))?.publishedRevisionId as string
            const next = (await write(owner, documentOf(), null, 'web', first)).headers.get('etag')

            for (const [method, path, body] of [
                ...writes,
                ['POST', '/web/config/validate', undefined]
            ] as const) {
                for (const what of ['discarded', 'published'] as const) {
                    const refused = await call(owner, method, path, body, { 'if-match': tags[what] })
                    const at = `${method} ${path} ${what}`

                    expect(refused.status, at).toBe(412)
                    expect(refused.headers.get('etag'), at).toBe(next)
                    const told = (await refused.json()) as Told
                    expect(told.code, at).toBe(`config.draft_${what}`)
                    expect(told.detail, at).toContain('another one has been opened since')
                    expect(told.draftVersion, at).toBe(1)
                }
            }
        })

        it('says neither of a revision this project does not have', async () => {
            const owner = person('owner')
            const { discarded } = await closedDrafts(owner)
            await create(owner, 'api')
            const told = async (etag: string) =>
                (await (await write(owner, documentOf('api'), etag, 'api')).json()) as Told

            // Another project's revision, with nothing open and then with a draft open.
            expect(await told(discarded)).toMatchObject({
                code: 'config.draft_conflict',
                detail: expect.stringContaining('not open in this project')
            })
            expect((await write(owner, documentOf('api'), null, 'api')).status).toBe(201)
            expect(await told(discarded)).toMatchObject({
                code: 'config.draft_conflict',
                detail: expect.stringContaining('The draft is now'),
                draftVersion: 1
            })
        })

        it('answers 404 to a discard or publish with no draft open that names none it could read', async () => {
            const owner = person('owner')
            await create(owner)

            for (const [method, path, body] of writes.slice(1)) {
                for (const headers of [undefined, { 'if-match': '*' }]) {
                    const refused = await call(owner, method, path, body, headers)

                    expect(refused.status, `${method} ${path}`).toBe(404)
                    expect(((await refused.json()) as Told).code).toBe('config.no_draft')
                }
            }
        })

        it('says the draft was discarded when the discard wins the race with any write on it', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            const project = (await store.findProject(org, 'web'))?.id as string
            const discard = async () => {
                const open = (await store.getOpenRevision(project)) as RevisionRow
                expect(await store.discardDraft(open.id, open.draftVersion, now)).toBe(true)
            }
            const racing = build({
                saveDraft: async () => void (await discard()),
                discardDraft: async () => {
                    await discard()
                    return false
                },
                publish: async () => {
                    await discard()
                    return { published: false, reason: 'stale' }
                },
                requestApproval: async () => {
                    await discard()
                    return false
                },
                rejectApproval: async (...args) => {
                    await store.rejectApproval(...args)
                    await discard()
                    return false
                }
            })
            const send = async (who: Who, method: string, path: string, etag: string, body?: unknown) => {
                const answer = await racing.request(`${BASE}/api/v1/projects/web/config/${path}`, {
                    method,
                    headers: { ...who.headers, 'content-type': 'application/json', 'if-match': etag },
                    ...(body !== undefined && { body: JSON.stringify(body) })
                })

                expect(answer.status, `${method} ${path}`).toBe(412)
                return ((await answer.json()) as { code: string }).code
            }
            const open = async () => (await write(owner, documentOf())).headers.get('etag') as string
            const yes = { acknowledgeWarnings: true }

            for (const [method, path, body] of [
                ['PUT', 'draft', { document: {} }],
                ['DELETE', 'draft', undefined],
                ['POST', 'publish', yes]
            ] as const) {
                expect(await send(owner, method, path, await open(), body), `${method} ${path}`).toBe(
                    'config.draft_discarded'
                )
            }

            // Asking for approval, and sending the revision back, lose to it the same way.
            await write(owner, withProduction(), await open())
            expect(await send(owner, 'POST', 'publish', await tagOf(owner), yes)).toBe(
                'config.draft_discarded'
            )
            const { revisionId, etag } = await submit(owner, withProduction())
            expect(await send(admin, 'POST', `revisions/${revisionId}/reject`, etag, { reason: 'No' })).toBe(
                'config.draft_discarded'
            )

            // And where another draft was opened before the loser is answered.
            const reopened = build({
                saveDraft: async () => {
                    await discard()
                    expect((await write(admin, documentOf())).status).toBe(201)
                    return undefined
                }
            })
            const late = await reopened.request(`${BASE}/api/v1/projects/web/config/draft`, {
                method: 'PUT',
                headers: { ...owner.headers, 'content-type': 'application/json', 'if-match': await open() },
                body: JSON.stringify({ document: {} })
            })

            expect(late.headers.get('etag')).toBe(await tagOf(admin))
            expect(await late.json()).toMatchObject({ code: 'config.draft_discarded', draftVersion: 1 })
        })

        it('is discarded only at the ETag the caller read', async () => {
            const owner = person('owner')
            await create(owner)
            await write(owner, documentOf())

            const blind = await call(owner, 'DELETE', '/web/config/draft')
            expect(blind.status).toBe(428)
            expect(await blind.json()).toMatchObject({
                code: 'config.draft_conflict',
                title: 'If-Match required'
            })
            expect(
                (await call(owner, 'DELETE', '/web/config/draft', undefined, { 'if-match': 'x' })).status
            ).toBe(400)
            expect(
                (
                    await call(owner, 'DELETE', '/web/config/draft', undefined, {
                        'if-match': await tagOf(owner)
                    })
                ).status
            ).toBe(204)
            expect(events).toMatchObject([{ type: 'config.revision.discarded' }])
            expect((await call(owner, 'GET', '/web/config/draft')).status).toBe(404)
        })

        it('refuses what the database cannot store, before it gets there', async () => {
            const owner = person('owner')
            await create(owner)

            for (const document of [
                { project: { name: 'a\u0000b' } },
                { ['a\u0000b']: 1 },
                { items: [['\ud800']] }
            ]) {
                const refused = await write(owner, document)

                expect(refused.status).toBe(422)
                expect(await refused.json()).toMatchObject({
                    code: 'validation.failed',
                    title: 'The draft cannot be stored',
                    words: { id: 'validation.failed.draft_unstorable' }
                })
            }
            const number = await app.request(`${BASE}/api/v1/projects/web/config/draft`, {
                method: 'PUT',
                headers: { ...owner.headers, 'content-type': 'application/json' },
                body: '{"baseRevisionId":null,"document":{"a":1e999}}'
            })
            expect(await number.json()).toMatchObject({ words: { id: 'validation.failed.draft_number' } })

            // A schemaVersion the column cannot hold is kept in the document, and checked at publish.
            expect((await write(owner, { schemaVersion: 9_999_999_999 })).status).toBe(201)
            const project = await store.findProject(org, 'web')
            expect((await store.getOpenRevision(project?.id as string))?.schemaVersion).toBe(SCHEMA_VERSION)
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

    describe('published revision history', () => {
        const path = '/web/config/revisions'

        it('lists only published metadata, newest first, with stable cursor pages', async () => {
            const owner = person('owner')
            const member = person('member')
            expect((await create(owner)).status).toBe(201)
            expect(await (await call(member, 'GET', path)).json()).toEqual({
                items: [],
                nextCursor: null
            })
            expect((await write(owner, documentOf())).ok).toBe(true)
            const first = await publish(owner, await tagOf(owner))
            expect(first.status).toBe(200)
            const firstId = ((await first.json()) as { revisionId: string }).revisionId
            expect((await write(owner, documentOf(), undefined, 'web', firstId)).ok).toBe(true)
            const second = await publish(owner, await tagOf(owner))
            expect(second.status).toBe(200)
            const secondId = ((await second.json()) as { revisionId: string }).revisionId
            expect((await write(owner, documentOf(), undefined, 'web', secondId)).ok).toBe(true)
            const page = await call(member, 'GET', `${path}?limit=1`)
            expect(page.status).toBe(200)
            expect(page.headers.get('cache-control')).toBe('no-store')
            const { items, nextCursor } = (await page.json()) as { items: unknown[]; nextCursor: string }
            expect(items).toEqual([
                { revisionId: secondId, number: 2, status: 'published', publishedAt: now.toISOString() }
            ])
            expect((await call(member, 'GET', `${path}?cursor=${nextCursor}!`)).status).toBe(422)
            const [projectId] = JSON.parse(Buffer.from(nextCursor, 'base64url').toString('utf8')) as [
                string,
                number
            ]
            const unsafe = Buffer.from(JSON.stringify([projectId, Number.MAX_SAFE_INTEGER + 1])).toString(
                'base64url'
            )
            expect((await call(member, 'GET', `${path}?cursor=${unsafe}`)).status).toBe(422)
            expect((await create(owner, 'another')).status).toBe(201)
            expect((await call(member, 'GET', `/another/config/revisions?cursor=${nextCursor}`)).status).toBe(
                422
            )
            const older = await call(member, 'GET', `${path}?limit=1&cursor=${nextCursor}`)
            expect(await older.json()).toEqual({
                items: [
                    { revisionId: firstId, number: 1, status: 'superseded', publishedAt: now.toISOString() }
                ],
                nextCursor: null
            })
        })

        it('passes stored project keys to the exact history lookup', async () => {
            const owner = person('owner')
            const id = `A${ids.next().slice(1).toUpperCase()}`
            await store.createProject({ id, orgId: org, slug: 'web', name: 'Web', now })
            let calls = 0
            app = build({
                pageRevisionHistory: async (scope, projectId, page) => {
                    calls++
                    expect(scope).toEqual({ orgId: org })
                    expect(projectId).toBe(id)
                    expect(page).toMatchObject({ exactIds: true })
                    return []
                }
            })
            const response = await call(owner, 'GET', path)
            expect(response.status).toBe(200)
            expect(calls).toBe(1)
        })

        it('returns a superseded document only to a configurator of the same project', async () => {
            const owner = person('owner')
            const member = person('member')
            expect((await create(owner)).status).toBe(201)
            expect((await write(owner, documentOf())).ok).toBe(true)
            const first = await publish(owner, await tagOf(owner))
            expect(first.status).toBe(200)
            const { revisionId } = (await first.json()) as { revisionId: string }
            const newer = documentOf('web', (doc) => {
                doc.project.name = 'New name'
            })
            expect((await write(owner, newer, undefined, 'web', revisionId)).ok).toBe(true)
            const second = await publish(owner, await tagOf(owner))
            expect(second.status).toBe(200)
            const { revisionId: currentId } = (await second.json()) as { revisionId: string }
            app = build(
                { projectRolesOf: async (_scope, _project, user) => (user === member.id ? ['builder'] : []) },
                'public, max-age=60'
            )
            const wrongViewer = await call(member, 'GET', `${path}/${currentId}`, undefined, {
                'x-grant-viewer': owner.id
            })
            expect(wrongViewer.status).toBe(409)
            expect(await wrongViewer.json()).toMatchObject({ code: 'auth.session_changed' })
            expect(wrongViewer.headers.get('cache-control')).toBe('no-store')
            const current = await call(member, 'GET', `${path}/${currentId}`)
            expect(current.status).toBe(200)
            expect(current.headers.get('cache-control')).toBe('no-store')
            expect(await current.json()).toMatchObject({ status: 'published', document: newer })
            const result = await call(owner, 'GET', `${path}/${revisionId}`)
            expect(result.status).toBe(200)
            expect(result.headers.get('cache-control')).toBe('no-store')
            expect(await result.json()).toMatchObject({
                revisionId,
                number: 1,
                status: 'superseded',
                publishedAt: now.toISOString(),
                document: documentOf()
            })
            expect((await call(person('member'), 'GET', `${path}/${revisionId}`)).status).toBe(403)
            expect((await call({ headers: {} }, 'GET', `${path}/${revisionId}`)).status).toBe(401)
            expect((await create(owner, 'another')).status).toBe(201)
            expect((await call(owner, 'GET', `/another/config/revisions/${revisionId}`)).status).toBe(404)
            expect((await call(owner, 'GET', `${path}/invalid`)).status).toBe(404)
        })

        it('hides drafts from revision detail and returns a retryable problem when lookup fails', async () => {
            const owner = person('owner')
            await create(owner)
            expect((await write(owner, documentOf())).ok).toBe(true)
            const draft = await call(owner, 'GET', '/web/config/draft')
            const { id: revisionId } = (await draft.json()) as { id: string }
            expect(revisionId).toBeTruthy()
            expect((await call(owner, 'GET', `${path}/${revisionId}`)).status).toBe(404)
            app = build({
                getRevision: async () => {
                    throw new Error('test revision read failure')
                }
            })
            const failed = await call(owner, 'GET', `${path}/${revisionId}`)
            expect(failed.status).toBe(503)
            expect(failed.headers.get('cache-control')).toBe('no-store')
            expect(await failed.json()).toMatchObject({ code: 'config.revision_unavailable' })
        })

        it('requires organization membership and rejects invalid pages', async () => {
            const owner = person('owner')
            await create(owner)
            expect((await call({ headers: {} }, 'GET', path)).status).toBe(401)
            const other = person('owner')
            const otherOrg = ids.next()
            people.set(other.id, { id: other.id, active: otherOrg, roles: { [otherOrg]: 'owner' } })
            expect((await call(other, 'GET', path)).status).toBe(404)
            for (const query of [
                'limit=0',
                'cursor=invalid',
                `cursor=${Buffer.from('[9007199254740992]').toString('base64url')}`
            ]) {
                expect((await call(owner, 'GET', `${path}?${query}`)).status).toBe(422)
            }
        })
        it.each(['findProject', 'pageRevisionHistory'] as const)(
            'returns a retryable problem when %s fails',
            async (method) => {
                const owner = person('owner')
                await create(owner)
                app = build({
                    [method]: async () => {
                        throw new Error('test history read failure')
                    }
                })
                const response = await call(owner, 'GET', path)
                expect(response.status).toBe(503)
                expect(await response.json()).toMatchObject({
                    code: 'config.history_unavailable',
                    words: { id: 'config.history_unavailable' }
                })
            }
        )
        it('refuses unreadable stored revision dates', async () => {
            const owner = person('owner')
            await create(owner)
            app = build({
                pageRevisionHistory: async () => [
                    {
                        id: ids.next(),
                        number: 1,
                        status: 'published',
                        publishedAt: new Date(NaN)
                    }
                ]
            })
            const response = await call(owner, 'GET', path)
            expect(response.status).toBe(503)
            expect(response.headers.get('cache-control')).toBe('no-store')
            expect(await response.json()).toMatchObject({
                code: 'config.history_unavailable',
                words: { id: 'config.history_unavailable' }
            })
        })
    })

    describe('one project: GET and PATCH /api/v1/projects/{project}', () => {
        const read = (who: Who, ref = 'web') => call(who, 'GET', `/${ref}`)
        const rename = (who: Who, body: unknown = { name: 'Shop' }, ref = 'web') =>
            call(who, 'PATCH', `/${ref}`, body)
        /** A member of another organization. */
        function stranger() {
            const who = person('owner')
            const other = ids.next()
            people.set(who.id, { id: who.id, active: other, roles: { [other]: 'owner' } })
            return who
        }

        it('is read by any member, by slug or id, with what it has published', async () => {
            const owner = person('owner')
            const { id } = (await (await create(owner)).json()) as { id: string }
            const member = person('member')

            for (const ref of ['web', id]) {
                expect(await (await read(member, ref)).json()).toEqual({
                    id,
                    slug: 'web',
                    name: 'Web',
                    archived: false,
                    publishedRevisionId: null
                })
            }
            const revisionId = await published(owner, documentOf(), null)
            expect(await (await read(member)).json()).toMatchObject({ publishedRevisionId: revisionId })
        })

        it('is a plain 404 to another organization, to read or to change', async () => {
            const owner = person('owner')
            const { id } = (await (await create(owner)).json()) as { id: string }
            const other = stranger()

            for (const ref of ['web', id]) {
                for (const response of [await read(other, ref), await rename(other, { name: 'Mine' }, ref)]) {
                    expect([response.status, await codeOf(response)]).toEqual([404, 'not_found'])
                }
            }
            expect(await codeOf(await read(owner, 'nothing'))).toBe('not_found')
            expect(await (await read(owner, 'nothing')).json()).toMatchObject({
                words: { id: 'not_found.config_project', params: { ref: 'nothing' } }
            })
            expect((await read({ headers: {} })).status).toBe(401)
            expect((await rename({ headers: {} })).status).toBe(401)
            expect(await (await read(owner)).json()).toMatchObject({ name: 'Web' })
        })

        it('is renamed while it has published nothing, keeping its slug', async () => {
            const owner = person('owner')
            await create(owner)

            const response = await rename(owner)

            expect(response.status).toBe(200)
            expect(await response.json()).toMatchObject({ slug: 'web', name: 'Shop' })
            expect(await (await read(owner)).json()).toMatchObject({ name: 'Shop' })
        })

        it('names the refusals of a change', async () => {
            const owner = person('owner')
            await create(owner)
            const member = person('member')

            for (const [response, id] of [
                [await rename(member), 'auth.forbidden.configure_project'],
                [await rename(owner, { name: '' }), 'validation.failed.project_change'],
                [await rename(owner, { name: 'a'.repeat(5_000) }), 'request.too_large.project_change']
            ] as const) {
                expect(await response.json()).toMatchObject({ words: { id } })
            }
        })

        it('takes the name from the configuration once published, and says how to change it', async () => {
            const owner = person('owner')
            await create(owner)
            await rename(owner)
            // The draft has a name of its own, which the first publish takes.
            await published(owner, documentOf(), null)
            expect(await (await read(owner)).json()).toMatchObject({ name: 'Web' })

            const refused = await rename(owner)

            expect(refused.status).toBe(409)
            expect(await refused.json()).toMatchObject({
                code: 'project.name_from_config',
                words: { id: 'project.name_from_config', params: { project: 'web' } },
                detail: expect.stringContaining('Change project.name in the draft and publish it.')
            })
            expect(await (await read(owner)).json()).toMatchObject({ name: 'Web' })
        })

        it('is refused when a publish lands before the name is written', async () => {
            const owner = person('owner')
            await create(owner)
            app = build({ renameProject: async () => false })

            expect(await codeOf(await rename(owner))).toBe('project.name_from_config')
        })

        it('is archived and restored, published or not, and recorded once for each change', async () => {
            const owner = person('owner')
            await create(owner)
            await published(owner, documentOf(), null)
            projectEvents = []
            const archive = (archived: boolean, who = owner) => rename(who, { archived })
            const listed = async () =>
                ((await (await call(person('member'), 'GET', '')).json()) as { items: unknown[] }).items

            const forbidden = await archive(true, person('member'))
            expect([forbidden.status, await codeOf(forbidden)]).toEqual([403, 'auth.forbidden'])
            expect(await codeOf(await archive(true, stranger()))).toBe('not_found')

            for (const archived of [true, true, false, false]) {
                const response = await archive(archived)

                expect(response.status).toBe(200)
                expect(await response.json()).toMatchObject({ slug: 'web', name: 'Web', archived })
                expect(await (await read(owner)).json()).toMatchObject({ archived })
                expect(await listed()).toEqual([expect.objectContaining({ slug: 'web', archived })])
            }
            expect(projectEvents).toEqual(['project.archived', 'project.restored'])
        })

        it('is changed only by someone who may configure it, one thing at a time', async () => {
            const owner = person('owner')
            await create(owner)

            const forbidden = await rename(person('member'))
            expect([forbidden.status, await codeOf(forbidden)]).toEqual([403, 'auth.forbidden'])

            for (const body of [
                {},
                { name: '' },
                { name: 'x'.repeat(61) },
                { name: 'two\nlines' },
                { slug: 'shop' },
                { name: 'Shop', slug: 'shop' },
                { name: 'Shop', archived: true },
                { archived: 'yes' }
            ]) {
                const refused = await rename(owner, body)

                expect([body, refused.status, await codeOf(refused)]).toEqual([
                    body,
                    422,
                    'validation.failed'
                ])
            }
            const large = await rename(owner, { name: 'x'.repeat(5000) })
            expect([large.status, await codeOf(large)]).toEqual([413, 'request.too_large'])
            expect(await (await read(owner)).json()).toMatchObject({ slug: 'web', name: 'Web' })
        })

        it('asks again who the caller is once the body has arrived', async () => {
            const owner = person('owner')
            await create(owner)
            const caller = people.get(owner.id)
            if (!caller) throw new Error('test owner is missing')
            const body = new ReadableStream(
                {
                    pull(controller) {
                        caller.roles[org] = 'member'
                        controller.enqueue(new TextEncoder().encode('{"name":"Shop"}'))
                        controller.close()
                    }
                },
                { highWaterMark: 0 }
            )

            const response = await app.request(`${BASE}/api/v1/projects/web`, {
                method: 'PATCH',
                headers: { ...owner.headers, 'content-type': 'application/json' },
                body,
                duplex: 'half'
            } as RequestInit)

            expect([response.status, await codeOf(response)]).toEqual([403, 'auth.forbidden'])
            caller.roles[org] = 'owner'
            expect(await (await read(owner)).json()).toMatchObject({ name: 'Web' })
        })
    })

    describe('GET …/actions/{actionId}/snippet', () => {
        const snippet = (who: Who, action = 'ship', query = '') =>
            call(who, 'GET', `/web/actions/${action}/snippet${query}`)
        /** A draft whose action starts a workflow. No connection is chosen yet, nor the repository. */
        async function drafted(who: Who, executor: object = {}, mapping: object = {}) {
            await create(who)
            const document = documentOf('web', (document) => {
                document.actions[0].executor = { kind: 'github.workflow_dispatch', ...executor }
                document.actions[0].result = { mode: 'callback' }
                document.actions[0].mapping = { release_tag: '{{ release.tag }}', ...mapping }
            })
            expect((await write(who, document)).status).toBe(201)
        }

        it('writes the workflow of an action from the names in its settings, and no value', async () => {
            const owner = person('owner')
            await drafted(
                owner,
                { config: { repo: 'acme/app', workflow: 'ship.yml' } },
                { api_key: '{{ secrets.STORE_KEY }}', note: 'a value of the mapping' }
            )

            const response = await snippet(owner)

            expect(response.status).toBe(200)
            expect(response.headers.get('cache-control')).toBe('no-store')
            const answer = (await response.json()) as { content: string; notes: string[] }
            expect(answer).toMatchObject({
                config: 'draft',
                language: 'yaml',
                title: '.github/workflows/ship.yml',
                notes: expect.arrayContaining([expect.stringContaining('only once the CLI is published')])
            })
            expect(answer.content).toContain('workflow_dispatch')
            expect(answer.content).toContain('GRANT_INPUT_API_KEY: ${{ inputs.api_key }}')
            expect(JSON.stringify(answer)).not.toMatch(/STORE_KEY|a value of the mapping|acme\/app/)
        })

        it.each([
            ['{{release.tag}}', true],
            ['v{{ release.tag }}', false],
            ['{{ release.id }}', false]
        ])(
            'offers to check out the tag only for an input that is the tag alone (%s)',
            async (value, offered) => {
                const owner = person('owner')
                await drafted(owner, {}, { release_tag: value })

                const { content } = (await (await snippet(owner)).json()) as { content: string }

                expect(content.includes('#   ref: ${{ inputs.release_tag }}')).toBe(offered)
            }
        )

        it('writes none while a name of the mapping would not be the YAML it looks like', async () => {
            const owner = person('owner')
            await drafted(owner, {}, { 'x: 1\n  run': 'y' })

            const refused = await snippet(owner)

            expect(refused.status).toBe(422)
            const answer = (await refused.json()) as { code: string; errors: Array<{ code: string }> }
            expect(answer.code).toBe('config.invalid')
            expect(answer.errors.map(({ code }) => code)).toEqual(['executor.github.invalid_input_name'])
            expect(JSON.stringify(answer)).not.toContain('workflow_dispatch:')
        })

        it('says which actions have one, and which configuration it read', async () => {
            const owner = person('owner')
            await create(owner)
            await published(owner, documentOf(), null)
            const cases: Array<[Response, number, string]> = [
                [await snippet(owner), 404, 'config.no_draft'],
                [await snippet(owner, 'ship', '?config=published'), 422, 'snippet.unavailable'],
                [await snippet(owner, 'nothing', '?config=published'), 404, 'not_found'],
                [await snippet(owner, 'ship', '?config=latest'), 422, 'validation.failed']
            ]

            for (const [response, status, code] of cases) {
                expect([response.status, await codeOf(response)]).toEqual([status, code])
            }
            expect(await (await snippet(owner)).json()).toMatchObject({
                words: { id: 'config.no_draft.tried', params: { project: 'web' } }
            })
            const missing = await snippet(owner, 'nothing', '?config=published')
            expect(await missing.json()).toMatchObject({
                detail: 'The published configuration of project web has no action nothing.'
            })
        })

        it('is for those who may configure the project, and a plain 404 to another organization', async () => {
            const owner = person('owner')
            await drafted(owner)

            const forbidden = await snippet(person('member'))
            expect([forbidden.status, await codeOf(forbidden)]).toEqual([403, 'auth.forbidden'])
            expect(await (await snippet(person('member'))).json()).toMatchObject({
                words: { id: 'auth.forbidden.configure_snippets', params: { project: 'web' } }
            })
            const stranger = person('owner')
            const other = ids.next()
            people.set(stranger.id, { id: stranger.id, active: other, roles: { [other]: 'owner' } })
            const hidden = await snippet(stranger)
            expect([hidden.status, await codeOf(hidden)]).toEqual([404, 'not_found'])
            expect((await snippet({ headers: {} })).status).toBe(401)
        })
    })

    describe('POST …/release-types/test', () => {
        const path = '/web/release-types/test'
        const test = (who: Who, body: unknown) => call(who, 'POST', path, body)
        type Result = {
            tag: string
            type: string | null
            version: Record<string, unknown> | null
            refusal: { code: string; message: string; hint?: string } | null
            types: Array<{
                type: string
                captures?: object
                refusal: { code: string; message: string } | null
            }>
        }
        const results = async (response: Response) => {
            expect(response.status).toBe(200)
            return ((await response.json()) as { results: Result[] }).results
        }
        const type = (id: string, pattern: string, more: object = {}) => ({
            id,
            name: id,
            detection: { sources: [{ kind: 'api' }] },
            matching: { tagPattern: { value: pattern } },
            ...more
        })
        /** A project whose draft takes these release types; the action goes with the first. */
        async function drafted(who: Who, ...types: ReturnType<typeof type>[]) {
            await create(who)
            const document = documentOf('web', (document) => {
                document.releaseTypes = types
                document.actions[0].availability.releaseTypes = [types[0]?.id]
            })
            expect((await write(who, document)).status).toBe(201)
            return document
        }

        it('names why who may not configure the project cannot test its tags', async () => {
            await drafted(person('owner'), type('release', 'v*'))

            const refused = await test(person('member'), { tags: ['v1'] })

            expect(refused.status).toBe(403)
            expect(await refused.json()).toMatchObject({
                words: { id: 'auth.forbidden.configure_tags', params: { project: 'web' } }
            })
        })

        it('takes 30 tests a minute from a person, and says when to send more', async () => {
            const owner = person('owner')
            await drafted(owner, type('web', 'v*'))
            for (let sent = 0; sent < 30; sent++) {
                expect((await test(owner, { tags: ['v1.0.0'] })).status).toBe(200)
            }

            const over = await test(owner, { tags: ['v1.0.0'] })

            expect(over.status).toBe(429)
            expect(over.headers.get('retry-after')).toBe('60')
            const limited = (await over.json()) as Record<string, string>
            expect(limited).toMatchObject({
                code: 'rate_limited',
                detail: expect.stringContaining('30 tag tests per minute'),
                words: { id: 'rate_limited.tag_tests', params: { max: 30 } }
            })
            expect(untold(limited)).toEqual([])
            // Counted for each person: another may still test.
            expect((await test(person('owner'), { tags: ['v1.0.0'] })).status).toBe(200)
        })

        /** A project that has published a type of `v*`, with a draft of these release types over it. */
        async function redrafted(who: Who, releaseTypes: object[]) {
            const published = await drafted(who, type('web', 'v*'))
            expect((await publish(who, await tagOf(who))).status).toBe(200)
            const { publishedRevisionId } = (await (await call(who, 'GET', '/web')).json()) as {
                publishedRevisionId: string
            }
            const written = await write(who, { ...published, releaseTypes }, null, 'web', publishedRevisionId)
            expect(written.status).toBe(201)
        }

        it('tests no tag against a draft whose matching patterns are over the limit, and says so', async () => {
            const owner = person('owner')
            // Each is some 16 million units, and compiles fast: there is room for 3.
            const releaseTypes = Array.from({ length: 4 }, (_, t) => {
                const id = t === 0 ? 'web' : `web-${t}`
                const value = `${'.{1000}'.repeat(60)}-${t}`

                return type(id, '', { matching: { tagPattern: { syntax: 'regex', value } } })
            })
            await redrafted(owner, releaseTypes)

            const refused = await test(owner, { tags: ['v1.0.0'] })

            expect(refused.status).toBe(422)
            expect(await refused.json()).toMatchObject({
                code: 'config.invalid',
                detail: expect.stringContaining('no tag was tested'),
                words: { id: 'config.invalid.tag_patterns' },
                errors: [{ code: 'CFG-409', path: 'releaseTypes[web-3].matching.tagPattern.value' }]
            })
            // What is published is tested as before.
            expect(await results(await test(owner, { tags: ['v1.0.0'], config: 'published' }))).toMatchObject(
                [{ type: 'web' }]
            )
        })

        it('tests a draft that is over the limit only in what matching never reads', async () => {
            const owner = person('owner')
            // Each path takes a share of the limit, and there is room for some 900: these are 1,000.
            const releaseTypes = Array.from({ length: 20 }, (_, t) => {
                const id = t === 0 ? 'web' : `web-${t}`
                const paths = Array.from({ length: 50 }, (_, p) => `many/${t}/${p}`)

                return type(id, '', { matching: { tagPattern: { value: `many-${t}-*` }, paths } })
            })
            await redrafted(owner, releaseTypes)
            const checked = await call(owner, 'POST', '/web/config/validate')
            expect(await checked.json()).toMatchObject({ errors: [{ code: 'CFG-409' }] })

            expect(await results(await test(owner, { tags: ['many-0-1.0.0'] }))).toMatchObject([
                { type: 'web' }
            ])
        })

        it('takes a body as large as its tags may be', async () => {
            const owner = person('owner')
            await drafted(owner, type('web', 'v*'))
            // Three bytes a character: over 150 KB in all.
            const tags = Array.from({ length: 50 }, () => 'ก'.repeat(1024))

            expect((await test(owner, { tags })).status).toBe(200)
        })

        it('runs one test at a time, so that two cannot take twice the thread', async () => {
            const owner = person('owner')
            await drafted(owner, type('web', 'v*'), type('every', '*'))
            const tags = Array.from({ length: 50 }, (_, index) => `v1.0.${index}`)

            const both = await Promise.all([test(owner, { tags }), test(person('owner'), { tags })])

            const refused = both.find((response) => response.status === 429)
            expect(both.map((response) => response.status).sort()).toEqual([200, 429])
            expect(refused?.headers.get('retry-after')).toBe('5')
            expect(await refused?.json()).toMatchObject({
                code: 'rate_limited',
                detail: expect.stringContaining('Another tag test is running'),
                words: { id: 'rate_limited.tag_test_running' }
            })
            expect((await test(owner, { tags })).status).toBe(200)
        })

        it('stops after its time and says what to shorten, so that slow patterns cannot hold the server', async () => {
            const owner = person('owner')
            await drafted(owner, type('web', 'v*'))
            let time = now.getTime()
            // Two seconds pass at each look at the clock.
            const slow = vi.spyOn(clock, 'now').mockImplementation(() => {
                time += 2000
                return new Date(time)
            })

            try {
                const response = await test(owner, { tags: ['v1.0.0', 'v1.0.1', 'v1.0.2'] })

                expect(response.status).toBe(422)
                const slowed = (await response.json()) as Record<string, string>
                expect(slowed).toMatchObject({
                    code: 'release.test_too_slow',
                    detail: expect.stringMatching(/took more than 5 seconds.*shorten it.*send fewer tags/),
                    words: { id: 'release.test_too_slow', params: { seconds: 5 } }
                })
                expect(untold(slowed)).toEqual([])
            } finally {
                slow.mockRestore()
            }
            // The stopped test does not stay in the way of the next one.
            expect((await test(owner, { tags: ['v1.0.0'] })).status).toBe(200)
        })

        it('says which type takes each tag, what version it reads, and why the others do not', async () => {
            const owner = person('owner')
            await drafted(owner, type('mobile', 'mobile-v*.*.*'), type('web', 'v*'))

            const response = await test(owner, { tags: ['mobile-v1.4.0', 'nightly'] })

            expect(response.headers.get('cache-control')).toBe('no-store')
            const [taken, refused] = await results(response)
            expect(taken).toMatchObject({
                tag: 'mobile-v1.4.0',
                type: 'mobile',
                version: { scheme: 'semver', raw: '1.4.0', major: 1, minor: 4, patch: 0 },
                refusal: null,
                types: [
                    { type: 'mobile', refusal: null },
                    {
                        type: 'web',
                        version: null,
                        refusal: {
                            code: 'release.no_matching_type',
                            message: 'mobile-v1.4.0 does not match the tag pattern of release type web.'
                        }
                    }
                ]
            })
            expect(refused).toMatchObject({
                type: null,
                version: null,
                refusal: {
                    code: 'release.no_matching_type',
                    hint: 'Expected a tag like mobile-v*.*.* or v*.'
                }
            })
        })

        it('reports a tag that two types take, a version it cannot read, and a pattern that cannot be used', async () => {
            const owner = person('owner')
            await drafted(
                owner,
                type('one', 'v*'),
                type('two', 'v*'),
                type('broken', 'x', { matching: { tagPattern: { syntax: 'regex', value: '(' } } })
            )

            const [both, unread] = await results(await test(owner, { tags: ['v1.0.0', 'vnext'] }))

            expect(both?.types.map((each) => each.refusal?.code ?? 'takes')).toEqual([
                'takes',
                'takes',
                'release.invalid_pattern'
            ])
            // As announcing does, a type that cannot be read refuses the tag whatever else takes it.
            expect(both?.refusal?.code).toBe('release.invalid_pattern')
            expect(both?.refusal).toMatchObject({
                words: {
                    message: [
                        { id: 'release.unusable_part', params: { part: 'tag', type: 'broken' } },
                        { id: 'EXP-130.regex_reason' }
                    ]
                }
            })
            expect(unread?.types[0]?.refusal?.code).toBe('release.version_unreadable')

            const narrowed = await results(await test(owner, { tags: ['v1.0.0'], type: 'two' }))
            expect(narrowed[0]).toMatchObject({ type: 'two', refusal: null })
        })

        it('judges the source and the branch it is told of, as an announcement from there', async () => {
            const owner = person('owner')
            await drafted(
                owner,
                type('built', 'v*', {
                    detection: { sources: [{ kind: 'ci_run', source: 'app', workflow: 'build.yml' }] },
                    matching: { tagPattern: { value: 'v*' }, branches: ['main'] }
                })
            )
            const tags = ['v1.0.0']
            const source = { kind: 'ci_run', source: 'app', workflow: 'build.yml' }

            const [fromApi] = await results(await test(owner, { tags }))
            expect(fromApi?.refusal?.code).toBe('release.source_not_accepted')
            const [elsewhere] = await results(await test(owner, { tags, source, ref: 'refs/heads/feature' }))
            expect(elsewhere?.refusal?.code).toBe('release.branch_not_allowed')
            const [main] = await results(await test(owner, { tags, source, ref: 'refs/heads/main' }))
            expect(main).toMatchObject({ type: 'built', refusal: null })
        })

        it.each([
            [
                { kind: 'ci_run', source: 'app', workflow: 'build.yml' },
                'does not detect releases from `ci_run`',
                'release.tag_test.undetected'
            ],
            [
                { kind: 'scm_tag', source: 'app' },
                'does not detect releases from `scm_tag`',
                'release.tag_test.undetected'
            ],
            [{ kind: 'api', source: 'app' }, 'An announcement names no `source`', 'release.tag_test.fields'],
            [
                { kind: 'manual', workflow: 'build.yml' },
                'A release made by hand names no `workflow`',
                'release.tag_test.fields'
            ]
        ])('says that no release comes from %o, though a type takes the tag', async (source, said, id) => {
            const owner = person('owner')
            await drafted(owner, type('web', 'v*', { detection: { sources: [source] } }))

            const answer = (await (await test(owner, { tags: ['v1.0.0'], source })).json()) as {
                warning?: string
                results: Result[]
            }

            expect(answer.results[0]).toMatchObject({ type: 'web', refusal: null })
            expect(answer.warning).toContain(said)
            expect(answer).toMatchObject({ warningWords: { message: [{ id }] } })
        })

        it.each(['api', 'manual'])(
            'leaves out a `conclusion` of `%s`, which no sender says',
            async (kind) => {
                const owner = person('owner')
                await drafted(owner, type('web', 'v*', { detection: { sources: [{ kind }] } }))

                const answer = (await (
                    await test(owner, { tags: ['v1.0.0'], source: { kind, conclusion: 'failure' } })
                ).json()) as { warning?: string; results: Result[] }

                expect(answer.results[0]).toMatchObject({ type: 'web', refusal: null })
                expect(answer.warning).toContain('says no `conclusion`, so it was left out')
                expect(answer).toMatchObject({
                    warningWords: {
                        message: [{ id: 'release.tag_test.conclusion', params: { sender: kind } }]
                    }
                })
            }
        )

        it('warns of nothing for what announcing or creating by hand sends', async () => {
            const owner = person('owner')
            await drafted(owner, type('web', 'v*'))

            for (const source of [undefined, { kind: 'manual' }]) {
                const answer = await (await test(owner, { tags: ['v1.0.0'], source })).json()

                expect(answer).not.toHaveProperty('warning')
            }
        })

        it('names what the groups of a regex version pattern captured', async () => {
            const owner = person('owner')
            await drafted(
                owner,
                type('os', 'os-*', {
                    version: { scheme: 'regex', pattern: 'os-(?P<major>\\d+)-(?P<codename>[a-z]+)' }
                })
            )

            const [result] = await results(await test(owner, { tags: ['os-12-otter'] }))

            expect(result).toMatchObject({
                type: 'os',
                version: { scheme: 'regex', major: 12 },
                types: [{ type: 'os', captures: { major: '12', codename: 'otter' } }]
            })
        })

        it('tests what is published when asked, and the draft otherwise', async () => {
            const owner = person('owner')
            await create(owner)
            const first = await published(owner, documentOf(), null)
            const none = await test(owner, { tags: ['v1'] })
            expect([none.status, await codeOf(none)]).toEqual([404, 'config.no_draft'])

            const changed = documentOf('web', (document) => {
                document.releaseTypes[0].matching.tagPattern.value = 'web-*'
            })
            await write(owner, changed, undefined, 'web', first)
            const tags = ['v1.0.0']

            expect((await results(await test(owner, { tags })))[0]?.type).toBeNull()
            const published1 = await test(owner, { tags, config: 'published' })
            expect(await published1.json()).toMatchObject({
                config: 'published',
                revisionId: first,
                results: [{ type: 'web' }]
            })
        })

        it('says when there is nothing it can test against', async () => {
            const owner = person('owner')
            await create(owner)
            const unpublished = await test(owner, { tags: ['v1'], config: 'published' })
            expect(await unpublished.clone().json()).toMatchObject({
                words: { id: 'project.not_published.tried', params: { project: 'web' } }
            })
            expect([unpublished.status, await codeOf(unpublished)]).toEqual([404, 'project.not_published'])

            await write(owner, { schemaVersion: SCHEMA_VERSION, project: { slug: 'web', name: 'Web' } })
            const unread = await test(owner, { tags: ['v1'] })
            expect(unread.status).toBe(422)
            expect(await unread.json()).toMatchObject({
                code: 'config.invalid',
                words: { id: 'config.invalid.tried' },
                errors: expect.any(Array)
            })

            await write(owner, documentOf(), await tagOf(owner))
            const revisionId = await (async () => {
                const response = await publish(owner, await tagOf(owner))
                return ((await response.json()) as { revisionId: string }).revisionId
            })()
            const stored = (await store.getRevision(revisionId)) as RevisionRow
            app = build({ getPublished: async () => ({ ...stored, document: { schemaVersion: 999 } }) })
            const newer = await test(owner, { tags: ['v1'], config: 'published' })
            expect(newer.status).toBe(409)
            const answer = (await newer.json()) as { detail: string; words: { params: { why: string } } }
            const { why } = answer.words.params
            expect(answer.detail.endsWith(`(schemaVersion ${stored.schemaVersion}): ${why}`)).toBe(true)
            expect(answer).toMatchObject({
                code: 'config.unreadable',
                words: {
                    id: 'config.unreadable.published',
                    params: { project: 'web', version: stored.schemaVersion }
                }
            })
        })

        it('limits what it takes', async () => {
            const owner = person('owner')
            await drafted(owner, type('web', 'v*'))

            const [long] = await results(await test(owner, { tags: [`v${'1'.repeat(300)}`] }))
            expect(long?.refusal?.code).toBe('release.invalid_tag')

            for (const body of [
                {},
                { tags: [] },
                { tags: Array(51).fill('v1') },
                { tags: ['v'.repeat(1025)] },
                { tags: ['v1'], config: 'latest' },
                { tags: ['v1'], source: { kind: 'telepathy' } },
                { tags: ['v1'], document: {} }
            ]) {
                const refused = await test(owner, body)
                expect(await refused.clone().json()).toMatchObject({
                    words: { id: 'validation.failed.tag_test', params: { tags: 50 } }
                })
                expect([refused.status, await codeOf(refused)]).toEqual([422, 'validation.failed'])
            }
            const large = await test(owner, { tags: ['v1'], type: 'x'.repeat(600_000) })
            expect(large.status).toBe(413)
            const body = (await large.json()) as Record<string, string>
            expect(body).toMatchObject({
                code: 'request.too_large',
                detail: 'Send at most 50 tags, in a body of at most 512 KB.',
                words: { id: 'request.too_large.tag_test', params: { tags: 50, kb: 512 } }
            })
            expect(untold(body)).toEqual([])
        })

        it('is for someone who may configure the project, and is a plain 404 elsewhere', async () => {
            const owner = person('owner')
            await drafted(owner, type('secret-plan', 'v*'))
            const body = { tags: ['v1.0.0'] }

            const member = await test(person('member'), body)
            expect(member.status).toBe(403)
            expect(await member.text()).not.toContain('secret-plan')
            expect((await test({ headers: {} }, body)).status).toBe(401)
            const stranger = person('owner')
            const other = ids.next()
            people.set(stranger.id, { id: stranger.id, active: other, roles: { [other]: 'owner' } })
            const theirs = await test(stranger, body)
            expect([theirs.status, await codeOf(theirs)]).toEqual([404, 'not_found'])
        })
    })

    describe('GET …/config/diff', () => {
        const path = '/web/config/diff'
        const read = async (who: Who, query = '') =>
            (await (await call(who, 'GET', `${path}${query}`)).json()) as {
                from: unknown
                to: unknown
                changes: Array<{ op: string; path: string }>
            }
        /** Revision 1 named One, then revision 2 named Two. */
        async function twice(who: Who) {
            await create(who)
            const first = await published(who, named('One'), null)
            const second = await published(who, named('Two'), first)
            return { first, second }
        }

        it('shows what publishing the draft would change, by default', async () => {
            const owner = person('owner')
            const { second } = await twice(owner)
            const opened = await write(owner, named('Three'), undefined, 'web', second)
            const { id } = (await opened.json()) as { id: string }

            const response = await call(owner, 'GET', path)

            expect(response.status).toBe(200)
            expect(response.headers.get('cache-control')).toBe('no-store')
            // Only what was changed: neither side shows the defaults the other has filled in.
            expect(await response.json()).toEqual({
                from: { revisionId: second, status: 'published', number: 2 },
                to: { revisionId: id, status: 'draft', number: null, draftVersion: 1 },
                changes: [{ op: 'replace', path: 'project.name', from: 'Two', to: 'Three' }]
            })
        })

        it('compares any two revisions of the history, either way round', async () => {
            const owner = person('owner')
            const { first, second } = await twice(owner)

            expect(await read(owner, `?from=${first}&to=published`)).toEqual({
                from: { revisionId: first, status: 'superseded', number: 1 },
                to: { revisionId: second, status: 'published', number: 2 },
                changes: [{ op: 'replace', path: 'project.name', from: 'One', to: 'Two' }]
            })
            expect((await read(owner, `?from=${second}&to=${first}`)).changes).toEqual([
                { op: 'replace', path: 'project.name', from: 'Two', to: 'One' }
            ])
            expect((await read(owner, '?to=published')).changes).toEqual([])
        })

        it('writes each kind of change as 03 §19.4 does, naming list items by identity', async () => {
            const owner = person('owner')
            await create(owner)
            const vars = (...keys: string[]) => keys.map((key) => ({ key, value: key.toLowerCase() }))
            const before = documentOf('web', (document) => {
                document.variables = vars('A', 'B')
                document.secrets = [{ name: 'OLD_KEY' }]
            })
            const revisionId = await published(owner, before, null)
            const after = documentOf('web', (document) => {
                document.variables = vars('B', 'A')
                document.actions[0].label = 'Deliver'
                document.channels = [{ id: 'team', kind: 'slack', connection: ids.next(), target: 'C1' }]
            })
            await write(owner, after, undefined, 'web', revisionId)

            const { changes } = await read(owner)

            expect(changes).toContainEqual({
                op: 'replace',
                path: 'actions[ship].label',
                from: 'Ship',
                to: 'Deliver'
            })
            expect(changes).toContainEqual({
                op: 'reorder',
                path: 'variables',
                from: ['A', 'B'],
                to: ['B', 'A']
            })
            expect(changes).toContainEqual({ op: 'remove', path: 'secrets[OLD_KEY]' })
            expect(changes).toContainEqual({
                op: 'add',
                path: 'channels[team]',
                value: expect.objectContaining({ id: 'team', target: 'C1' })
            })
            expect(changes).toHaveLength(4)
        })

        it('compares with nothing where nothing is published', async () => {
            const owner = person('owner')
            await create(owner)
            await write(owner, documentOf())

            const compared = await read(owner)

            expect(compared.from).toBeNull()
            expect(compared.changes.map(({ op, path }) => `${op} ${path}`)).toEqual(
                expect.arrayContaining(['add project', 'add environments', 'add actions'])
            )
        })

        it('compares the revision that waits for approval', async () => {
            const owner = person('owner')
            await create(owner)
            const first = await published(owner, documentOf(), null)
            await write(owner, withProduction(), undefined, 'web', first)
            expect((await publish(owner, await tagOf(owner))).status).toBe(202)

            const compared = await read(owner)

            expect(compared.to).toMatchObject({ status: 'pending_approval', number: null })
            expect(compared.changes.map(({ path }) => path)).toContain('environments[production]')
        })

        it('says there is no draft, or that the draft cannot be read', async () => {
            const owner = person('owner')
            await create(owner)
            const none = await call(owner, 'GET', path)
            expect(none.status).toBe(404)
            expect(await none.json()).toMatchObject({ code: 'config.no_draft' })

            await write(owner, { schemaVersion: SCHEMA_VERSION, project: { slug: 'web', name: 'Web' } })
            const unread = await call(owner, 'GET', path)

            expect(unread.status).toBe(422)
            expect(await unread.json()).toMatchObject({
                code: 'config.invalid',
                words: { id: 'config.invalid.compare' },
                errors: expect.arrayContaining([expect.objectContaining({ path: 'environments' })])
            })
        })

        it('answers 404 for anything that is not this project’s history', async () => {
            const owner = person('owner')
            await create(owner)
            const first = await published(owner, documentOf(), null)
            await write(owner, documentOf(), undefined, 'web', first)
            const { id: draftId } = (await (await call(owner, 'GET', '/web/config/draft')).json()) as {
                id: string
            }
            await create(owner, 'another')
            await write(owner, documentOf('another'), undefined, 'another')
            const theirs = await call(owner, 'GET', '/another/config/draft')
            const published2 = await call(
                owner,
                'POST',
                '/another/config/publish',
                { acknowledgeWarnings: true },
                { 'if-match': theirs.headers.get('etag') as string }
            )
            const { revisionId: elsewhere } = (await published2.json()) as { revisionId: string }
            const stranger = person('owner')
            const otherOrg = ids.next()
            people.set(stranger.id, { id: stranger.id, active: otherOrg, roles: { [otherOrg]: 'owner' } })

            // A revision of another project, the draft by its id, an id of no revision, and no id at all.
            for (const ref of [elsewhere, draftId, ids.next(), 'latest']) {
                for (const side of ['from', 'to']) {
                    const response = await call(owner, 'GET', `${path}?${side}=${ref}`)

                    expect([ref, response.status, await codeOf(response)]).toEqual([ref, 404, 'not_found'])
                }
            }
            // Another organization has no such project, whatever it names it by.
            expect(await codeOf(await call(stranger, 'GET', `${path}?from=${first}`))).toBe('not_found')
            await call(stranger, 'POST', '', { slug: 'web', name: 'Web' })
            const across = await call(stranger, 'GET', `${path}?from=${first}&to=published`)
            expect([across.status, await codeOf(across)]).toEqual([404, 'not_found'])
        })

        it('shows nothing to someone who may not configure the project', async () => {
            const owner = person('owner')
            const { first, second } = await twice(owner)
            await write(owner, named('Secret plan'), undefined, 'web', second)
            const member = person('member')

            for (const query of ['', `?from=${first}&to=${second}`, '?to=published', `?from=${ids.next()}`]) {
                const response = await call(member, 'GET', `${path}${query}`)
                const text = await response.text()

                expect([response.status, JSON.parse(text).code]).toEqual([403, 'auth.forbidden'])
                expect(text).not.toContain('Secret plan')
            }
            expect((await call({ headers: {} }, 'GET', path)).status).toBe(401)
        })

        it('says a newer Grant wrote a revision, or that one may have', async () => {
            const owner = person('owner')
            const { first } = await twice(owner)
            const stored = (await store.getRevision(first)) as RevisionRow
            const unread = async (document: Record<string, unknown>) => {
                app = build({ getRevision: async () => ({ ...stored, document }) })
                const response = await call(owner, 'GET', `${path}?from=${first}&to=${first}`)

                expect(response.status).toBe(409)
                return response.json()
            }

            expect(await unread({ schemaVersion: 999 })).toMatchObject({
                code: 'config.unreadable',
                detail: expect.stringContaining('schemaVersion 999 is newer'),
                hint: 'Upgrade Grant, or compare other revisions.',
                words: {
                    id: 'config.unreadable.compare_newer',
                    params: { version: 999, supported: SCHEMA_VERSION }
                }
            })
            const mayBe = {
                code: 'config.unreadable',
                words: { id: 'config.unreadable.compare' },
                detail: expect.stringContaining('This server cannot read what is stored'),
                hint: expect.stringMatching(/A newer Grant may have written it.*administrator/)
            }
            const [environment] = (stored.document as { environments: object[] }).environments

            // A field or a value a later release added under the same schemaVersion, and damage.
            expect(await unread({ ...(stored.document as object), addedLater: true })).toMatchObject(mayBe)
            expect(
                await unread({
                    ...(stored.document as object),
                    environments: [{ ...environment, color: 'addedLater' }]
                })
            ).toMatchObject(mayBe)
            expect(await unread({ schemaVersion: SCHEMA_VERSION, project: 'web' })).toMatchObject(mayBe)
        })

        it('logs a failed read without its words, and leaves a fault in comparing as one', async () => {
            const owner = person('owner')
            const { first } = await twice(owner)
            const logged: Array<[object, string]> = []
            const log: ErrorLog = { error: (fields, message) => logged.push([fields, message]) }
            app = build(
                {
                    getRevision: async () => {
                        throw new Error('SELECT document FROM the-test')
                    }
                },
                undefined,
                log
            )
            const failed = await call(owner, 'GET', `${path}?to=published`)

            expect(failed.status).toBe(503)
            expect(await failed.json()).toMatchObject({
                code: 'config.revision_unavailable',
                title: 'Could not load what to compare',
                words: { id: 'config.compare_unavailable' }
            })
            expect(logged).toEqual([[expect.any(Object), 'what to compare could not be read']])
            expect(JSON.stringify(logged)).not.toContain('the-test')

            // Read, and then not what anything here can walk.
            const stored = (await store.getRevision(first)) as RevisionRow
            const broken = new Proxy(
                {},
                {
                    get: () => {
                        throw new Error('test fault')
                    }
                }
            )
            app = build({ getRevision: async () => ({ ...stored, document: broken }) }, undefined, log)

            expect((await call(owner, 'GET', `${path}?to=published`)).status).toBe(500)
            expect(logged.at(-1)?.[1]).toBe('a request failed without being handled')
        })

        it.each(['findProject', 'projectRolesOf'] as const)(
            'can be asked again when %s fails before anything is compared',
            async (method) => {
                const owner = person('owner')
                await create(owner)
                const logged: string[] = []
                app = build(
                    {
                        [method]: async () => {
                            throw new Error('SELECT role FROM the-test')
                        }
                    },
                    undefined,
                    { error: (fields, message) => logged.push(`${JSON.stringify(fields)} ${message}`) }
                )
                const failed = await call(owner, 'GET', path)

                expect([failed.status, await codeOf(failed)]).toEqual([503, 'config.revision_unavailable'])
                expect(logged).toEqual([expect.stringContaining('what to compare could not be read')])
                expect(logged.join()).not.toContain('the-test')
            }
        )

        /** The app, whose first read of the project is from before revision 2 was published. */
        function behind(first: string, overrides: Partial<Store> = {}) {
            const reads = { project: 0 }
            app = build({
                findProject: async (orgId, ref) => {
                    const row = await store.findProject(orgId, ref)
                    reads.project += 1
                    return row && reads.project === 1 ? { ...row, publishedRevisionId: first } : row
                },
                ...overrides
            })
            return reads
        }

        it.each(['', '?from=draft&to=published'])(
            'reads again when a publish lands between what is published and the draft (%s)',
            async (query) => {
                const owner = person('owner')
                const { first, second } = await twice(owner)
                await write(owner, named('Three'), undefined, 'web', second)
                const reads = behind(first)

                const compared = await read(owner, query)

                expect(query ? compared.to : compared.from).toMatchObject({ revisionId: second })
                expect(compared.changes).toEqual([expect.objectContaining({ path: 'project.name' })])
                expect(JSON.stringify(compared.changes)).not.toContain('One')
                expect(reads.project).toBe(2)
            }
        )

        it('compares a draft that really is older than what is published, reading twice and no more', async () => {
            const owner = person('owner')
            const { first, second } = await twice(owner)
            await write(owner, named('Three'), undefined, 'web', second)
            const reads = { project: 0 }
            app = build({
                findProject: async (orgId, ref) => {
                    reads.project += 1
                    return store.findProject(orgId, ref)
                },
                getOpenRevision: async (projectId) => {
                    const row = await store.getOpenRevision(projectId)
                    return row && { ...row, baseRevisionId: first }
                }
            })

            expect(await read(owner)).toMatchObject({
                from: { revisionId: second },
                changes: [{ op: 'replace', path: 'project.name', from: 'Two', to: 'Three' }]
            })
            expect(reads.project).toBe(2)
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
            ).toMatchObject({ valid: true, requiresApproval: true, summary: { touchesProtected: true } })
        })

        it.each([
            ['PUT', 'draft'],
            ['POST', 'validate']
        ] as const)(
            'authorizes %s %s before pulling a streaming body and rechecks access after upload',
            async (method, endpoint) => {
                const owner = person('owner')
                await create(owner)
                const member = people.get(owner.id)
                if (!member) throw new Error('test owner is missing')
                const attempt = async (headers: Record<string, string>, mode: 'oversized' | 'revoked') => {
                    let pulled = false
                    const body = new ReadableStream(
                        {
                            pull(controller) {
                                pulled = true
                                if (mode === 'revoked') member.roles[org] = 'member'
                                controller.enqueue(
                                    mode === 'oversized'
                                        ? new Uint8Array(512 * 1024 + 1)
                                        : new TextEncoder().encode(
                                              JSON.stringify({
                                                  document: documentOf(),
                                                  ...(endpoint === 'draft' && { baseRevisionId: null })
                                              })
                                          )
                                )
                                controller.close()
                            }
                        },
                        { highWaterMark: 0 }
                    )
                    const response = await app.request(`${BASE}/api/v1/projects/web/config/${endpoint}`, {
                        method,
                        headers,
                        body,
                        duplex: 'half'
                    } as RequestInit)
                    return { status: response.status, pulled }
                }
                expect(await attempt({}, 'oversized')).toEqual({ status: 401, pulled: false })
                expect(await attempt(person('member').headers, 'oversized')).toEqual({
                    status: 403,
                    pulled: false
                })
                expect(await attempt(owner.headers, 'oversized')).toEqual({ status: 413, pulled: true })
                expect(await attempt(owner.headers, 'revoked')).toEqual({ status: 403, pulled: true })
                expect((await call(person('owner'), 'GET', '/web/config/draft')).status).toBe(404)
                expect(events).toEqual([])
            }
        )

        it.each([
            ['PUT', 'draft'],
            ['POST', 'validate']
        ] as const)(
            'refuses %s %s if the post-upload project recheck fails or resolves another project',
            async (method, endpoint) => {
                const owner = person('owner')
                await create(owner)
                await create(owner, 'another')
                const target = `/web/config/${endpoint}`
                const body = { document: documentOf(), ...(endpoint === 'draft' && { baseRevisionId: null }) }
                for (const issue of ['unavailable', 'changed'] as const) {
                    let reads = 0
                    app = build({
                        findProject: async (orgId, ref) => {
                            if (++reads === 1) return store.findProject(orgId, ref)
                            if (issue === 'unavailable') throw new Error('test project access failure')
                            return store.findProject(orgId, 'another')
                        }
                    })
                    const response = await call(owner, method, target, body)
                    expect(response.status).toBe(issue === 'unavailable' ? 503 : 403)
                    if (issue === 'unavailable') {
                        expect(await response.json()).toMatchObject({ code: 'config.access_unavailable' })
                    }
                }
                app = build()
                expect((await call(owner, 'GET', '/web/config/draft')).status).toBe(404)
                expect((await call(owner, 'GET', '/another/config/draft')).status).toBe(404)
            }
        )

        it.each([
            ['NUL', '\u0000'],
            ['unpaired surrogate', '\ud800']
        ] as const)('reports %s in text before the user tries to save', async (_label, character) => {
            const owner = person('owner')
            await create(owner)
            const document = documentOf('web', (doc) => {
                doc.project.name = `Before${character}After`
            })
            const result = await call(owner, 'POST', '/web/config/validate', { document })
            expect(result.status).toBe(200)
            expect(await result.json()).toMatchObject({
                valid: false,
                errors: [
                    {
                        code: 'CFG-103',
                        pointer: ['project', 'name'],
                        words: { id: 'CFG-103.unstorable' }
                    }
                ]
            })
            expect((await write(owner, document)).status).toBe(422)
            expect((await call(owner, 'GET', '/web/config/draft')).status).toBe(404)
        })

        it('reports an invalid object key without printing that key', async () => {
            const owner = person('owner')
            await create(owner)
            const document = documentOf('web', (doc) => {
                doc.actions[0].executor.config = { 'bad\u0000key': 'value' }
            })
            const response = await call(owner, 'POST', '/web/config/validate', { document })
            expect(response.status).toBe(200)
            expect(await response.json()).toMatchObject({
                valid: false,
                errors: [
                    {
                        code: 'CFG-103',
                        pointer: ['actions', 0, 'executor', 'config'],
                        words: { id: 'CFG-103.unstorable_key' }
                    }
                ]
            })
        })

        // Beside each English sentence, what names it, so that a page can say it in another language.
        it('names what a check finds in the structure of a document', async () => {
            const owner = person('owner')
            await create(owner)
            const document = documentOf('web', (doc) => {
                doc.project.colour = 'red'
            })
            const response = await call(owner, 'POST', '/web/config/validate', { document })
            const { errors } = (await response.json()) as { errors: Parameters<typeof untold>[0][] }

            expect(errors).toEqual([
                expect.objectContaining({ words: { id: 'CFG-101', params: { key: 'colour' } } })
            ])
            expect(errors.flatMap(untold)).toEqual([])
        })

        // The name may be a token pasted where it belongs, and a check's answer is passed on.
        it('names no header in the answer about text it cannot store', async () => {
            const owner = person('owner')
            await create(owner)
            const document = documentOf('web', (doc) => {
                doc.actions[0].executor.config = { headers: { 'sk-acme-0123456789': 'a\u0000b' } }
            })
            const response = await call(owner, 'POST', '/web/config/validate', { document })
            const checked = await response.text()

            expect(checked).not.toContain('sk-acme')
            expect(JSON.parse(checked).errors).toContainEqual(
                expect.objectContaining({
                    code: 'CFG-103',
                    pointer: ['actions', 0, 'executor', 'config', 'headers'],
                    message: expect.stringMatching(
                        /^Header 1 of headers \(a name of 18 characters\): Text has/
                    )
                })
            )
        })

        it('keeps independent schema errors when reporting unstoreable text', async () => {
            const owner = person('owner')
            await create(owner)
            const document = documentOf('web', (doc) => {
                doc.project.name = 'Before\u0000After'
                doc.actions[0].order = 'not a number'
            })
            const result = await call(owner, 'POST', '/web/config/validate', { document })
            expect(await result.json()).toMatchObject({
                valid: false,
                errors: expect.arrayContaining([
                    expect.objectContaining({ pointer: ['project', 'name'] }),
                    expect.objectContaining({ pointer: ['actions', 0, 'order'] })
                ])
            })
        })

        it('rejects numeric overflow without saving it as null', async () => {
            const owner = person('owner')
            await create(owner)
            const document = documentOf('web', (doc) => {
                doc.actions[0].executor.config = { threshold: 'OVERFLOW' }
            })
            const body = JSON.stringify({ document, baseRevisionId: null }).replace('"OVERFLOW"', '1e400')
            const check = await app.request(`${BASE}/api/v1/projects/web/config/validate`, {
                method: 'POST',
                headers: { ...owner.headers, 'content-type': 'application/json' },
                body: JSON.stringify({ document }).replace('"OVERFLOW"', '1e400')
            })
            expect(check.status).toBe(200)
            expect(await check.json()).toMatchObject({
                valid: false,
                errors: [{ code: 'CFG-103', pointer: ['actions', 0, 'executor', 'config', 'threshold'] }]
            })
            const save = await app.request(`${BASE}/api/v1/projects/web/config/draft`, {
                method: 'PUT',
                headers: { ...owner.headers, 'content-type': 'application/json' },
                body
            })
            expect(save.status).toBe(422)
            expect((await call(owner, 'GET', '/web/config/draft')).status).toBe(404)
        })

        it('authorizes before pulling a publication body', async () => {
            const owner = person('owner')
            await create(owner)
            await write(owner, documentOf())
            const etag = await tagOf(owner)
            const attempt = async (headers: Record<string, string>, tag?: string) => {
                let pulled = false
                const body = new ReadableStream(
                    {
                        pull(controller) {
                            pulled = true
                            controller.enqueue(new Uint8Array(512 * 1024 + 1))
                            controller.close()
                        }
                    },
                    { highWaterMark: 0 }
                )
                const response = await app.request(`${BASE}/api/v1/projects/web/config/publish`, {
                    method: 'POST',
                    headers: { ...headers, ...(tag && { 'if-match': tag }) },
                    body,
                    duplex: 'half'
                } as RequestInit)
                return { status: response.status, pulled }
            }
            expect(await attempt({}, etag)).toEqual({ status: 401, pulled: false })
            expect(await attempt(person('member').headers, etag)).toEqual({ status: 403, pulled: false })
            expect(await attempt(owner.headers, etag)).toEqual({ status: 413, pulled: true })
            expect(await tagOf(owner)).toBe(etag)
            expect(events).toEqual([])
        })

        it('does not publish when the caller loses configuration access during upload', async () => {
            const owner = person('owner')
            await create(owner)
            await write(owner, documentOf())
            const etag = await tagOf(owner)
            const member = people.get(owner.id)
            if (!member) throw new Error('test owner is missing')
            const body = new ReadableStream(
                {
                    pull(controller) {
                        member.roles[org] = 'member'
                        controller.enqueue(new TextEncoder().encode('{"acknowledgeWarnings":true}'))
                        controller.close()
                    }
                },
                { highWaterMark: 0 }
            )
            const response = await app.request(`${BASE}/api/v1/projects/web/config/publish`, {
                method: 'POST',
                headers: { ...owner.headers, 'if-match': etag },
                body,
                duplex: 'half'
            } as RequestInit)
            expect(response.status).toBe(403)
            expect(await tagOf(person('owner'))).toBe(etag)
            expect(events).toEqual([])
        })

        it.each(['missing', 'wrong status', 'changed'] as const)(
            'does not publish when the draft base is %s',
            async (failure) => {
                const owner = person('owner')
                await create(owner)
                await write(owner, documentOf())
                const first = await publish(owner, await tagOf(owner))
                expect(first.status).toBe(200)
                const { revisionId } = (await first.json()) as { revisionId: string }
                expect((await write(owner, documentOf(), undefined, 'web', revisionId)).ok).toBe(true)
                const tag = await tagOf(owner)
                app = build({
                    getRevision: async (...args) => {
                        const revision = await store.getRevision(...args)
                        return failure === 'missing'
                            ? undefined
                            : revision && { ...revision, status: 'draft' }
                    },
                    findProject: async (...args) => {
                        const found = await store.findProject(...args)
                        return failure === 'changed' && found
                            ? { ...found, publishedRevisionId: ids.next() }
                            : found
                    }
                })
                const refused = await publish(owner, tag)
                expect(refused.status).toBe(409)
                expect(await refused.json()).toMatchObject({
                    code: failure === 'changed' ? 'config.rebase_required' : 'config.base_unavailable'
                })
                expect(await tagOf(owner)).toBe(tag)
                expect(await (await call(owner, 'GET', '/web/config')).json()).toMatchObject({ revisionId })
                expect(events.map(({ type }) => type)).toEqual(['config.revision.published'])
            }
        )

        it('warns, and refuses nothing, where a secret an action reads is kept nowhere', async () => {
            const owner = person('owner')
            await create(owner)
            const connection = ids.next()
            await store.createConnection({
                id: connection,
                orgId: org,
                kind: 'http',
                name: 'api',
                config: { baseUrl: 'https://api.example.com' },
                connectorVersion: '0.1.0',
                createdBy: owner.id,
                now,
                secrets: []
            })
            const reading = documentOf('web', (document) => {
                const auth = { type: 'bearer', secret: '{{ secrets.API_TOKEN }}' }
                document.actions[0].executor = {
                    kind: 'http.request',
                    connection,
                    config: { path: '/deploy', auth }
                }
                delete document.actions[0].result
            })
            expect((await write(owner, reading)).status).toBe(201)
            const warned = async () => {
                const checked = (await (await call(owner, 'POST', '/web/config/validate')).json()) as {
                    valid: boolean
                    warnings: { code: string; message: string }[]
                }
                expect(checked.valid).toBe(true)
                return checked.warnings.filter(({ code }) => code === 'CFG-208').map(({ message }) => message)
            }

            expect(await warned()).toEqual([expect.stringContaining('has a secret `API_TOKEN`')])
            expect(await codeOf(await publish(owner, await tagOf(owner), false))).toBe(
                'config.unacknowledged_warnings'
            )

            const place = { projectId: (await store.findProject(org, 'web'))?.id as string }
            const secret = {
                id: ids.next(),
                name: 'API_TOKEN',
                version: 1,
                ciphertext: 'v1.nonce.value',
                wrappedDek: 'v1.nonce.dek',
                kekId: 'a1b2c3d4e5f60718',
                fingerprint: '0a1b2c3d'
            }
            const kept = { ...place, connectionId: connection, connectionRowVersion: 1, secret }
            expect(await store.writeProjectSecret({ orgId: org }, { ...kept, by: owner.id, now })).toBe(
                'written'
            )

            expect(await warned()).toEqual([])
            expect((await publish(owner, await tagOf(owner))).status).toBe(200)
        })

        it('warns at validate, publish and approval of a webhook channel nothing has an address for', async () => {
            const owner = person('owner')
            await create(owner)
            const connection = ids.next()
            await store.createConnection({
                id: connection,
                orgId: org,
                kind: 'google_chat',
                name: 'Chat',
                config: {},
                connectorVersion: '0.1.0',
                createdBy: owner.id,
                now,
                secrets: []
            })
            const posting = documentOf('web', (document) => {
                document.channels = [
                    { id: 'releases', kind: 'google_chat', mode: 'webhook', connection, target: 'ROOM_HOOK' }
                ]
            })
            expect((await write(owner, posting)).status).toBe(201)
            const warned = async () => {
                const checked = (await (await call(owner, 'POST', '/web/config/validate')).json()) as {
                    valid: boolean
                    warnings: { code: string; path: string }[]
                }
                expect(checked.valid).toBe(true)
                return checked.warnings.filter(({ code }) => code === 'CFG-720').map(({ path }) => path)
            }

            expect(await warned()).toEqual(['channels[releases].target'])
            const refused = await publish(owner, await tagOf(owner), false)
            expect(await refused.json()).toMatchObject({
                code: 'config.unacknowledged_warnings',
                warnings: expect.arrayContaining([expect.objectContaining({ code: 'CFG-720' })])
            })

            const projectId = (await store.findProject(org, 'web'))?.id as string
            const secret = {
                id: ids.next(),
                name: 'ROOM_HOOK',
                version: 1,
                ciphertext: 'v1.nonce.value',
                wrappedDek: 'v1.nonce.dek',
                kekId: 'a1b2c3d4e5f60718',
                fingerprint: '0a1b2c3d'
            }
            const kept = { projectId, connectionId: connection, connectionRowVersion: 1, secret }
            expect(await store.writeProjectSecret({ orgId: org }, { ...kept, by: owner.id, now })).toBe(
                'written'
            )

            expect(await warned()).toEqual([])
            const published = await publish(owner, await tagOf(owner))
            expect(published.status).toBe(200)

            // Whoever approves is told it too, before their yes.
            const admin = person('admin')
            seatMember(store, { id: ids.next(), userId: admin.id, organizationId: org, role: 'admin' })
            const elsewhere = withProduction()
            elsewhere.channels = [
                { id: 'releases', kind: 'google_chat', mode: 'webhook', connection, target: 'OTHER_HOOK' }
            ]
            const { revisionId: base } = (await published.json()) as { revisionId: string }
            expect((await write(owner, elsewhere, undefined, 'web', base)).status).toBe(201)
            const submitted = await publish(owner, await tagOf(owner))
            expect(submitted.status).toBe(202)
            const { revisionId } = (await submitted.json()) as { revisionId: string }
            const etag = await tagOf(admin)
            const unseen = await decide(admin, revisionId, 'approve', etag)
            expect(await unseen.json()).toMatchObject({
                code: 'config.unacknowledged_warnings',
                warnings: expect.arrayContaining([expect.objectContaining({ code: 'CFG-720' })])
            })
            const yes = await decide(admin, revisionId, 'approve', etag, { acknowledgeWarnings: true })
            expect(yes.status).toBe(200)
        })

        it('asks to confirm a kept address that channels would newly post to beside a protected environment', async () => {
            const owner = person('owner')
            await create(owner)
            const connection = ids.next()
            await store.createConnection({
                id: connection,
                orgId: org,
                kind: 'google_chat',
                name: 'Chat',
                config: {},
                connectorVersion: '0.1.0',
                createdBy: owner.id,
                now,
                secrets: []
            })
            const projectId = (await store.findProject(org, 'web'))?.id as string
            const secret = {
                id: ids.next(),
                name: 'ROOM_HOOK',
                version: 1,
                ciphertext: 'v1.nonce.value',
                wrappedDek: 'v1.nonce.dek',
                kekId: 'a1b2c3d4e5f60718',
                fingerprint: '0a1b2c3d'
            }
            const kept = { projectId, connectionId: connection, connectionRowVersion: 1, secret }
            await store.writeProjectSecret({ orgId: org }, { ...kept, by: owner.id, now })
            const posting = withProduction()
            posting.channels = [
                { id: 'releases', kind: 'google_chat', mode: 'webhook', connection, target: 'ROOM_HOOK' }
            ]
            expect((await write(owner, posting)).status).toBe(201)

            const refused = await publish(owner, await tagOf(owner))
            const told = (await refused.json()) as {
                code: string
                confirmProductionValues: string
                warnings: { code: string; path: string }[]
            }

            expect(told.code).toBe('config.unconfirmed_values')
            expect(told.warnings.filter(({ code }) => code === 'CFG-719')).toMatchObject([
                { path: 'channels[releases].target' }
            ])
        })

        it('is not silenced by a channel of the same name that has no connection and gets no cards', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            seatMember(store, { id: ids.next(), userId: admin.id, organizationId: org, role: 'admin' })
            const connection = ids.next()
            await store.createConnection({
                id: connection,
                orgId: org,
                kind: 'google_chat',
                name: 'Chat',
                config: {},
                connectorVersion: '0.1.0',
                createdBy: owner.id,
                now,
                secrets: []
            })
            const projectId = (await store.findProject(org, 'web'))?.id as string
            const secret = {
                id: ids.next(),
                name: 'ROOM_HOOK',
                version: 1,
                ciphertext: 'v1.nonce.value',
                wrappedDek: 'v1.nonce.dek',
                kekId: 'a1b2c3d4e5f60718',
                fingerprint: '0a1b2c3d'
            }
            const kept = { projectId, connectionId: connection, connectionRowVersion: 1, secret }
            await store.writeProjectSecret({ orgId: org }, { ...kept, by: owner.id, now })
            // A `webhook` channel needs no connection, and gets no cards without one.
            const dummy = { id: 'dummy', kind: 'webhook', target: 'ROOM_HOOK' }
            const first = withProduction()
            first.channels = [dummy]
            expect((await write(owner, first)).status).toBe(201)
            const submitted = await publish(owner, await tagOf(owner))
            expect(submitted.status).toBe(202)
            const { revisionId } = (await submitted.json()) as { revisionId: string }
            const approved = await decide(admin, revisionId, 'approve', await tagOf(admin), {
                acknowledgeWarnings: true
            })
            expect(approved.status).toBe(200)

            const posting = withProduction()
            posting.channels = [
                dummy,
                { id: 'releases', kind: 'google_chat', mode: 'webhook', connection, target: 'ROOM_HOOK' }
            ]
            expect((await write(owner, posting, undefined, 'web', revisionId)).status).toBe(201)

            const refused = await publish(owner, await tagOf(owner))
            const told = (await refused.json()) as {
                code: string
                warnings: { code: string; path: string }[]
            }

            expect(told.code).toBe('config.unconfirmed_values')
            expect(told.warnings.filter(({ code }) => code === 'CFG-719')).toMatchObject([
                { path: 'channels[releases].target' }
            ])
        })

        /** A value of the project's own, set while no action reached production with it. */
        async function valueKept() {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            seatMember(store, { id: ids.next(), userId: admin.id, organizationId: org, role: 'admin' })
            const connection = ids.next()
            await store.createConnection({
                id: connection,
                orgId: org,
                kind: 'http',
                name: 'Deploy API',
                config: { baseUrl: 'https://api.example.com' },
                connectorVersion: '0.1.0',
                createdBy: owner.id,
                now,
                secrets: []
            })
            // Set while no action reached production with it.
            const projectId = (await store.findProject(org, 'web'))?.id as string
            const secret = {
                id: ids.next(),
                name: 'API_TOKEN',
                version: 1,
                ciphertext: 'v1.nonce.value',
                wrappedDek: 'v1.nonce.dek',
                kekId: 'a1b2c3d4e5f60718',
                fingerprint: '0a1b2c3d'
            }
            const kept = { projectId, connectionId: connection, connectionRowVersion: 1, secret }
            await store.writeProjectSecret({ orgId: org }, { ...kept, by: owner.id, now })
            const sending = (change: (document: Record<string, any>) => void = () => {}) => {
                const document = withProduction()
                const auth = { type: 'bearer', secret: '{{ secrets.API_TOKEN }}' }
                const executor = { kind: 'http.request', connection, config: { path: '/deploy', auth } }
                document.actions[0].executor = executor
                delete document.actions[0].result
                change(document)
                return document
            }
            return { owner, admin, connection, projectId, secret, kept, sending }
        }

        type Told = {
            code?: string
            confirmProductionValues: string
            warnings: { code: string; message: string }[]
        }
        const valuesTold = async (response: Response) => {
            const body = (await response.json()) as Told
            const messages = body.warnings.flatMap((each) => (each.code === 'CFG-719' ? [each.message] : []))

            return { ...body, message: messages.join('\n') }
        }

        it('names who set a value by the proved address only to who may see addresses', async () => {
            const { owner, projectId, sending } = await valueKept()
            const builder = person('member')
            seatMember(store, { id: ids.next(), userId: builder.id, organizationId: org, role: 'member' })
            await store.setProjectRoles(
                { orgId: org },
                {
                    projectId,
                    userId: builder.id,
                    roles: ['builder'],
                    expiresAt: null,
                    ids: [ids.next()],
                    by: owner.id,
                    now
                }
            )
            // The one who set it takes another's title for a name; the address is what the provider vouched.
            const address = 'mallory@acme.test'
            const account = { id: owner.id, name: 'Alice (owner)', email: address, emailVerified: true }
            // biome-ignore lint/suspicious/noExplicitAny: Store exposes the dialect's auth database as unknown.
            const { db, schema } = store.authDatabase as any
            db.insert(schema.auth_user)
                .values({ ...account, createdAt: now, updatedAt: now })
                .onConflictDoUpdate({ target: schema.auth_user.id, set: account })
                .run()
            expect((await write(owner, sending())).status).toBe(201)

            const check = async (who: Who) => valuesTold(await call(who, 'POST', '/web/config/validate'))
            const seen = await check(owner)
            expect(seen.message).toContain(
                `The account ${address}, which calls itself “Alice (owner)”, set it on`
            )
            const unseen = await check(builder)
            expect(unseen.message).toContain('An account that calls itself “Alice (owner)” set it on')
            expect(JSON.stringify(unseen)).not.toContain(address)
            expect(unseen.confirmProductionValues).not.toBe(seen.confirmProductionValues)

            // Each confirms what they were told, and the refusal tells them no more than validate did.
            const send = async (who: Who, confirmProductionValues: string) =>
                call(
                    who,
                    'POST',
                    '/web/config/publish',
                    { acknowledgeWarnings: true, confirmProductionValues },
                    { 'if-match': await tagOf(who) }
                )
            const refused = await valuesTold(await send(builder, seen.confirmProductionValues))
            expect(refused).toMatchObject({
                code: 'config.unconfirmed_values',
                confirmProductionValues: unseen.confirmProductionValues
            })
            expect(JSON.stringify(refused)).not.toContain(address)
            expect((await send(builder, unseen.confirmProductionValues)).status).toBe(202)

            // Neither what is kept of the change nor what is recorded of it holds the address.
            expect(JSON.stringify(await store.getOpenRevision(projectId))).not.toContain(address)
            expect(events.map((each) => each.type)).toContain('config.revision.submitted')
            expect(JSON.stringify(events)).not.toContain(address)
        })

        it('takes the values’ own confirmation alone where there is no other warning', async () => {
            const { owner, sending } = await valueKept()
            const chat = ids.next()
            await store.createConnection({
                id: chat,
                orgId: org,
                kind: 'google_chat',
                name: 'Room',
                config: {},
                connectorVersion: '0.1.0',
                createdBy: owner.id,
                now,
                secrets: []
            })
            const quiet = sending((document) => {
                document.channels = [
                    { id: 'room', name: 'Room', kind: 'google_chat', connection: chat, target: 'spaces/AAAA' }
                ]
                document.project.defaultChannel = 'room'
            })
            expect((await write(owner, quiet)).status).toBe(201)

            const checked = await valuesTold(await call(owner, 'POST', '/web/config/validate'))
            expect(checked.warnings.map(({ code }) => code)).toEqual(['CFG-719'])
            const sent = await call(
                owner,
                'POST',
                '/web/config/publish',
                { confirmProductionValues: checked.confirmProductionValues },
                { 'if-match': await tagOf(owner) }
            )
            expect(sent.status).toBe(202)
        })

        it('warns at validate, publish and approve of a project’s value production would newly send', async () => {
            const { owner, admin, secret, kept, sending } = await valueKept()
            const told = async (response: Response) =>
                ((await response.json()) as { warnings: { code: string; message: string }[] }).warnings
                    .filter(({ code }) => code === 'CFG-719')
                    .map(({ message }) => message)
            const warning = [
                expect.stringContaining(
                    'value of `API_TOKEN` for the connection `Deploy API`. An account that calls itself “owner” set it on 2026-12-09 10:00 UTC (fingerprint `0a1b2c3d`)'
                )
            ]

            expect((await write(owner, sending())).status).toBe(201)
            expect(await told(await call(owner, 'POST', '/web/config/validate'))).toEqual(warning)
            const send = (who: Who, etag: string, body: object) =>
                call(who, 'POST', '/web/config/publish', body, { 'if-match': etag })
            type Told = { code: string; confirmProductionValues: string }
            const answer = async (response: Response) => {
                expect(response.status).toBe(422)
                return (await response.clone().json()) as Told
            }
            const { confirmProductionValues } = (await (
                await call(owner, 'POST', '/web/config/validate')
            ).json()) as Told
            const unread = await publish(owner, await tagOf(owner), false)
            expect(await answer(unread)).toMatchObject({
                code: 'config.unacknowledged_warnings',
                confirmProductionValues
            })
            expect(await told(unread)).toEqual(warning)
            // One yes to all the warnings is not one to these.
            const unconfirmed = await publish(owner, await tagOf(owner))
            expect(await answer(unconfirmed)).toMatchObject({
                code: 'config.unconfirmed_values',
                confirmProductionValues
            })
            expect(await told(unconfirmed)).toEqual(warning)
            const stale = await send(owner, await tagOf(owner), {
                acknowledgeWarnings: true,
                confirmProductionValues: 'f'.repeat(32)
            })
            expect((await answer(stale)).code).toBe('config.unconfirmed_values')

            // The value is set again before it is confirmed: what was told is not what would be sent.
            const { fingerprint: _, ...other } = secret
            await store.writeProjectSecret(
                { orgId: org },
                {
                    ...kept,
                    secret: { ...other, version: 2, fingerprint: '99999999' },
                    by: owner.id,
                    now
                }
            )
            const changed = await send(owner, await tagOf(owner), {
                acknowledgeWarnings: true,
                confirmProductionValues
            })
            const again = await answer(changed)
            expect(again.code).toBe('config.unconfirmed_values')
            expect(again.confirmProductionValues).not.toBe(confirmProductionValues)

            const yes = { acknowledgeWarnings: true, confirmProductionValues: again.confirmProductionValues }
            const submitted = await send(owner, await tagOf(owner), yes)
            expect(submitted.status).toBe(202)
            const { revisionId } = (await submitted.json()) as { revisionId: string }
            const etag = await tagOf(admin)
            const unseen = await decide(admin, revisionId, 'approve', etag)
            expect((await answer(unseen)).code).toBe('config.unacknowledged_warnings')
            const half = await decide(admin, revisionId, 'approve', etag, { acknowledgeWarnings: true })
            expect((await answer(half)).code).toBe('config.unconfirmed_values')
            expect((await decide(admin, revisionId, 'approve', etag, yes)).status).toBe(200)

            // Published as protected, it is not told of again.
            const relabeled = sending((document) => {
                document.actions[0].label = 'Ship it'
            })
            expect((await write(owner, relabeled, undefined, 'web', revisionId)).status).toBe(201)
            expect(await told(await call(owner, 'POST', '/web/config/validate'))).toEqual([])
        })

        it('judges who may use a connection at validate, publish and approve, as the limits are then', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            seatMember(store, { id: ids.next(), userId: admin.id, organizationId: org, role: 'admin' })
            const connection = ids.next()
            await store.createConnection({
                id: connection,
                orgId: org,
                kind: 'http',
                name: 'Deploy API',
                config: { baseUrl: 'https://api.example.com' },
                connectorVersion: '0.1.0',
                createdBy: owner.id,
                now,
                secrets: []
            })
            const limit = async (projectIds: string[] | null) => {
                const row = await store.getConnection({ orgId: org }, connection)
                await store.updateConnection(
                    { orgId: org },
                    {
                        id: connection,
                        expectedRowVersion: row?.rowVersion as number,
                        projectIds,
                        by: owner.id,
                        now
                    }
                )
            }
            const sending = (change: (document: Record<string, any>) => void = () => {}) => {
                const document = withProduction()
                const executor = { kind: 'http.request', connection, config: { path: '/deploy' } }
                document.actions[0].executor = executor
                delete document.actions[0].result
                change(document)
                return document
            }
            const found = async (response: Response) => {
                const body = (await response.json()) as Record<'errors' | 'warnings', { code: string }[]>

                return [body.errors, body.warnings].map(
                    (issues) => (issues ?? []).filter(({ code }) => code === 'CFG-215').length
                )
            }
            const validate = () => call(owner, 'POST', '/web/config/validate')

            await limit([ids.next()])
            expect((await write(owner, sending())).status).toBe(201)
            expect(await found(await validate())).toEqual([1, 0])
            const refused = await publish(owner, await tagOf(owner))
            expect(refused.status).toBe(422)
            expect(await found(refused)).toEqual([1, 0])

            // Allowed as it is submitted, and no longer as it is approved.
            await limit(null)
            const submitted = await publish(owner, await tagOf(owner))
            expect(submitted.status).toBe(202)
            const { revisionId } = (await submitted.json()) as { revisionId: string }
            const yes = { acknowledgeWarnings: true }
            await limit([])
            const late = await decide(admin, revisionId, 'approve', await tagOf(owner), yes)
            expect(late.status).toBe(422)
            expect(await found(late)).toEqual([1, 0])
            await limit(null)
            expect((await decide(admin, revisionId, 'approve', await tagOf(owner), yes)).status).toBe(200)

            // Published as it is: another change goes out, told of the limit.
            await limit([])
            const relabeled = sending((document) => {
                document.actions[0].label = 'Ship it'
            })
            expect((await write(owner, relabeled, undefined, 'web', revisionId)).status).toBe(201)
            expect(await found(await validate())).toEqual([0, 1])
            expect((await publish(owner, await tagOf(owner), false)).status).toBe(422)
            expect((await publish(owner, await tagOf(owner))).status).toBe(202)
        })

        it('publishes a checked draft the caller has read, and serves it', async () => {
            const owner = person('owner')
            await create(owner)
            await write(owner, documentOf())

            const blind = await call(owner, 'POST', '/web/config/publish', {})
            expect(blind.status).toBe(428)

            const published = await publish(owner, await tagOf(owner))
            expect(published.status).toBe(200)
            expect(await published.json()).toMatchObject({ status: 'published', number: 1 })
            expect(events.map((event) => event.type)).toEqual(['config.revision.published'])

            const served = await call(person('member'), 'GET', '/web/config')
            expect(await served.json()).toMatchObject({
                number: 1,
                publishedBy: owner.id,
                document: { project: { slug: 'web', icon: 'box' } }
            })
            expect((await call(owner, 'GET', '/web/config/draft')).status).toBe(404)
        })

        it('does not publish directly if the same draft was concurrently submitted for approval', async () => {
            const owner = person('owner')
            await create(owner)
            await write(owner, documentOf())
            const tag = await tagOf(owner)
            app = build({
                publish: async (input) => {
                    expect(input.expectedStatus).toBe('draft')
                    expect(
                        await store.requestApproval(
                            input.id,
                            input.expectedVersion,
                            input.changeSummary,
                            now,
                            owner.id
                        )
                    ).toBe(true)
                    return store.publish(input)
                }
            })
            const rejected = await publish(owner, tag)
            expect(rejected.status).toBe(409)
            expect(await rejected.json()).toMatchObject({ code: 'config.pending_approval' })
            expect(await tagOf(owner)).toBe(tag)
            expect((await call(owner, 'GET', '/web/config')).status).toBe(404)
            expect(events).toEqual([])
        })

        it('refuses errors, and asks to acknowledge warnings first', async () => {
            const owner = person('owner')
            await create(owner)
            await write(
                owner,
                documentOf('web', (document) => (document.actions[0].availability.releaseTypes = ['app']))
            )

            const invalid = await publish(owner, await tagOf(owner))
            expect(invalid.status).toBe(422)
            expect(await invalid.json()).toMatchObject({
                code: 'config.invalid',
                errors: [expect.objectContaining({ path: 'actions[ship].availability.releaseTypes[0]' })]
            })

            // An environment no action uses is a warning (CFG-704).
            await write(
                owner,
                documentOf('web', (document) => document.environments.push({ id: 'qa', name: 'QA' })),
                await tagOf(owner)
            )

            const warned = await publish(owner, await tagOf(owner), false)
            expect(warned.status).toBe(422)
            expect(await warned.json()).toMatchObject({
                code: 'config.unacknowledged_warnings',
                warnings: expect.arrayContaining([
                    expect.objectContaining({ code: 'CFG-704', path: 'environments[qa]' })
                ])
            })
            expect(
                (await call(owner, 'POST', '/web/config/publish', {}, { 'if-match': await tagOf(owner) }))
                    .status
            ).toBe(422)
            expect((await publish(owner, await tagOf(owner))).status).toBe(200)
        })

        it('takes 15 checks a minute from a person, and says when to send more', async () => {
            const owner = person('owner')
            await create(owner)
            const check = (who: Who) => call(who, 'POST', '/web/config/validate', { document: documentOf() })
            for (let sent = 0; sent < 15; sent++) expect((await check(owner)).status).toBe(200)

            const over = await check(owner)

            expect(over.status).toBe(429)
            expect(over.headers.get('retry-after')).toBe('60')
            expect(await over.json()).toMatchObject({
                code: 'rate_limited',
                detail: expect.stringContaining('15 calls a minute')
            })
            // Counted for each person, and for a minute.
            expect((await check(person('owner'))).status).toBe(200)
            now = new Date(now.getTime() + 60_000)
            expect((await check(owner)).status).toBe(200)
        })

        it('counts every call that checks a configuration together, and reads nothing it refuses', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            const { revisionId, etag } = await submit(owner, withProduction())
            const validate = () => call(admin, 'POST', '/web/config/validate', { document: documentOf() })
            /** One call of each route that runs the check, none of which gets anywhere. */
            const each = [
                () => call(admin, 'POST', '/import/check', { envelope: {} }),
                () => call(admin, 'POST', '/import', { envelope: {} }),
                () => publish(admin, etag),
                () => decide(admin, revisionId, 'approve', etag),
                () => call(admin, 'POST', '/web/export', { kind: 'grant.project' }),
                validate
            ]
            for (let round = 0; round < 2; round++) {
                for (const send of each) expect((await send()).status).not.toBe(429)
            }
            // Six calls each round, so three more make fifteen.
            for (const send of each.slice(0, 3)) expect((await send()).status).not.toBe(429)

            for (const send of each) {
                const over = await send()

                expect(over.status).toBe(429)
                expect(over.headers.get('retry-after')).toBe('60')
                expect(await over.json()).toMatchObject({ code: 'rate_limited' })
            }
            // Larger than any of these takes: refused for the limit first, so the size was never asked.
            const huge = 'x'.repeat(4200 * 1024)
            for (const path of [
                '/import/check',
                '/import',
                '/web/config/validate',
                '/web/config/publish',
                '/web/export',
                `/web/config/revisions/${revisionId}/approve`
            ]) {
                const over = await app.request(`${BASE}/api/v1/projects${path}`, {
                    method: 'POST',
                    headers: { ...admin.headers, 'content-type': 'application/json', 'if-match': etag },
                    body: huge
                })

                expect([path, over.status]).toEqual([path, 429])
            }
            now = new Date(now.getTime() + 60_000)
            expect(
                (await decide(admin, revisionId, 'approve', etag, { acknowledgeWarnings: true })).status
            ).toBe(200)
        })

        it('refuses more patterns than a configuration may have, when validating and publishing', async () => {
            const owner = person('owner')
            await create(owner)
            // Each pattern takes a share of the cap, and there is room for some 900: these are 1,020.
            const document = documentOf('web', (document) => {
                const [type] = document.releaseTypes

                document.releaseTypes = Array.from({ length: 20 }, (_, t) => ({
                    ...type,
                    id: t === 0 ? 'web' : `web-${t}`,
                    matching: {
                        tagPattern: { value: `many-${t}-*` },
                        paths: Array.from({ length: 50 }, (_, p) => `many/${t}/${p}`)
                    }
                }))
            })
            const over = {
                code: 'CFG-409',
                path: expect.stringMatching(/^releaseTypes\[web-17\]\.matching\./),
                message: expect.stringMatching(
                    /too many or too large together.*Shorten some or take some out/
                )
            }

            const checked = await call(owner, 'POST', '/web/config/validate', { document })
            expect(await checked.json()).toMatchObject({ valid: false, errors: [over] })

            // A draft takes it, to be repaired there, and no number of tries publishes it.
            expect((await write(owner, document)).status).toBe(201)

            for (let tries = 0; tries < 3; tries += 1) {
                const refused = await publish(owner, await tagOf(owner))

                expect(refused.status).toBe(422)
                expect(await refused.json()).toMatchObject({ code: 'config.invalid', errors: [over] })
            }
        })

        it('refuses a pattern that cannot be read, when validating and when publishing', async () => {
            const owner = person('owner')
            await create(owner)
            const document = documentOf(
                'web',
                (document) => (document.releaseTypes[0].matching.tagPattern.value = 'web-[')
            )
            const issue = {
                code: 'CFG-306',
                path: 'releaseTypes[web].matching.tagPattern.value',
                pointer: ['releaseTypes', 0, 'matching', 'tagPattern', 'value'],
                message: expect.stringMatching(/^This pattern can't be read: a `\[` has no `\]` after it/)
            }

            const checked = await call(owner, 'POST', '/web/config/validate', { document })
            expect(await checked.json()).toMatchObject({ valid: false, errors: [issue] })

            // A draft takes it, to be repaired there.
            expect((await write(owner, document)).status).toBe(201)
            const refused = await publish(owner, await tagOf(owner))
            expect(refused.status).toBe(422)
            expect(await refused.json()).toMatchObject({ code: 'config.invalid', errors: [issue] })
            expect((await call(owner, 'GET', '/web/config')).status).toBe(404)
        })

        it('renames the project with the document, unless another project has that slug', async () => {
            const owner = person('owner')
            await create(owner)
            await create(owner, 'shop')
            await write(owner, documentOf('shop'))

            const taken = await publish(owner, await tagOf(owner))
            expect(taken.status).toBe(409)
            expect(await taken.json()).toMatchObject({ code: 'project.slug_taken' })

            await write(owner, documentOf('storefront'), await tagOf(owner))
            expect((await publish(owner, await tagOf(owner))).status).toBe(200)
            expect((await call(owner, 'GET', '/storefront/config')).status).toBe(200)
        })
    })

    describe('who wrote the draft', () => {
        /** The app, reading these names for these people. */
        const accounts = (names: Map<string, string>) =>
            build({
                listUserNames: async (wanted) =>
                    wanted.flatMap((id) => {
                        const name = names.get(id)
                        return name ? [{ id, name }] : []
                    })
            })
        const read = async (who: Who) =>
            (await (await call(who, 'GET', '/web/config/draft')).json()) as Record<string, unknown>
        const at = (hour: number) => {
            now = new Date(`2026-12-09T${hour}:00:00Z`)
            return now.toISOString()
        }
        const unsaved = { savedAt: null, savedBy: null }
        const unsubmitted = { submittedAt: null, submittedBy: null }

        it('says who saved it last and when, then who submitted it, by id and name', async () => {
            const owner = person('owner')
            const admin = person('admin')
            const olive = { id: owner.id, name: 'Olive' }
            const ada = { id: admin.id, name: 'Ada' }
            app = accounts(new Map([olive, ada].map(({ id, name }) => [id, name])))
            await create(owner)

            const first = at(11)
            const opened = await write(owner, documentOf())
            expect(await opened.json()).toMatchObject({ savedAt: first, savedBy: olive, ...unsubmitted })

            const second = at(12)
            const saved = await write(admin, withProduction(), opened.headers.get('etag'))
            expect(await saved.json()).toMatchObject({
                savedAt: second,
                savedBy: ada,
                ...unsubmitted,
                editors: [owner.id, admin.id]
            })

            const third = at(13)
            expect((await publish(owner, await tagOf(owner))).status).toBe(202)
            expect(await read(admin)).toMatchObject({
                status: 'pending_approval',
                ...unsaved,
                submittedAt: third,
                submittedBy: olive,
                editors: [admin.id, owner.id]
            })
        })

        it('says nothing of either once it is sent back or withdrawn, until it is saved again', async () => {
            const owner = person('owner')
            const admin = person('admin')
            const olive = { id: owner.id, name: 'Olive' }
            app = accounts(new Map([[owner.id, 'Olive']]))
            await create(owner)

            const rejected = await submit(owner, withProduction())
            const reason = { reason: 'Not yet.' }
            expect((await decide(admin, rejected.revisionId, 'reject', rejected.etag, reason)).status).toBe(
                200
            )
            expect(await read(owner)).toMatchObject({ status: 'draft', ...unsaved, ...unsubmitted })

            const again = at(14)
            const saved = await write(owner, withProduction(), await tagOf(owner))
            expect(await saved.json()).toMatchObject({ savedAt: again, savedBy: olive, ...unsubmitted })

            const withdrawn = await submit(owner, withProduction())
            expect((await decide(owner, withdrawn.revisionId, 'reject', withdrawn.etag)).status).toBe(200)
            expect(await read(owner)).toMatchObject({ rejection: null, ...unsaved, ...unsubmitted })
        })

        it('answers the draft with ids and no names when the accounts cannot be read', async () => {
            const owner = person('owner')
            const logged: Array<[object, string]> = []
            app = build(
                {
                    listUserNames: async () => {
                        throw new Error('the-test')
                    }
                },
                undefined,
                { error: (fields, message) => logged.push([fields, message]) }
            )
            await create(owner)

            const opened = await write(owner, documentOf())

            expect(opened.status).toBe(201)
            expect(await opened.json()).toMatchObject({ savedBy: { id: owner.id, name: null } })
            expect(logged).toEqual([[expect.any(Object), 'could not read the names of who wrote a draft']])
            expect(JSON.stringify(logged)).not.toContain('the-test')
        })
    })

    describe('what names the sentences of a refusal', () => {
        it('names what is refused of a revision that waits, and of one that is not there', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            const { revisionId, etag } = await submit(owner, withProduction())
            const idOf = async (response: Response) =>
                ((await response.json()) as { words?: { id: string } }).words?.id

            expect(await idOf(await decide(admin, ids.next(), 'approve', etag))).toBe(
                'not_found.nothing_to_approve'
            )
            const garbled = { acknowledgeWarnings: 'yes' }
            expect(await idOf(await decide(admin, revisionId, 'approve', etag, garbled))).toBe(
                'validation.failed.publish_body'
            )
            expect(await idOf(await decide(owner, revisionId, 'approve', etag))).toBe(
                'approval.self_approval.config'
            )
        })

        /** The sentences an answer names. */
        const wordsOf = async (response: Response) => ((await response.json()) as { words?: unknown }).words

        it.each([
            ['slug_taken', 'project.slug_taken'],
            ['connection_missing', 'config.connection_missing']
        ] as const)('tells the author and the approver each their way out of %s', async (reason, id) => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            await write(owner, documentOf())
            app = build({ publish: async () => ({ published: false, reason }) })

            expect(await wordsOf(await publish(owner, await tagOf(owner)))).toMatchObject({
                id: `${id}.publish`
            })
            const { revisionId, etag } = await submit(owner, withProduction())
            expect(
                await wordsOf(await decide(admin, revisionId, 'approve', etag, { acknowledgeWarnings: true }))
            ).toMatchObject({ id: `${id}.approve` })
        })

        it('says that a change waits because of the protected environment', async () => {
            const owner = person('owner')
            await create(owner)
            await write(owner, withProduction())

            expect(await wordsOf(await publish(owner, await tagOf(owner)))).toEqual({
                id: 'config.submitted.protected'
            })
        })

        it('names what someone may not do, and asks an approver who changed to reload', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            const { revisionId, etag } = await submit(owner, withProduction())

            expect(await wordsOf(await decide(person('member'), revisionId, 'approve', etag))).toEqual({
                id: 'auth.forbidden.config_publish',
                params: { project: 'web' }
            })

            // Signed in as someone else while the body was on its way.
            const found = people.get(admin.id)
            if (!found) throw new Error('the person is missing')
            const another = person('admin').id
            const body = new ReadableStream(
                {
                    pull(controller) {
                        found.id = another
                        controller.enqueue(new TextEncoder().encode('{"acknowledgeWarnings":true}'))
                        controller.close()
                    }
                },
                { highWaterMark: 0 }
            )
            const changed = await app.request(
                `${BASE}/api/v1/projects/web/config/revisions/${revisionId}/approve`,
                {
                    method: 'POST',
                    headers: { ...admin.headers, 'content-type': 'application/json', 'if-match': etag },
                    body,
                    duplex: 'half'
                } as RequestInit
            )

            expect(await wordsOf(changed)).toEqual({ id: 'auth.forbidden.config_before_approve' })
        })
    })

    describe('approval of protected changes', () => {
        it('holds a protected change for someone else who can publish', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            const { revisionId, etag } = await submit(owner, withProduction())

            // Frozen while it waits.
            expect((await write(owner, documentOf(), etag)).status).toBe(409)
            expect((await publish(owner, etag)).status).toBe(409)

            const own = await decide(owner, revisionId, 'approve', etag)
            expect(own.status).toBe(403)
            expect(await own.json()).toMatchObject({ code: 'approval.self_approval' })
            expect((await decide(person('member'), revisionId, 'approve', etag)).status).toBe(403)

            // The approver names what they reviewed, and acknowledges its warnings.
            expect((await decide(admin, revisionId, 'approve')).status).toBe(428)
            expect(await (await decide(admin, revisionId, 'approve', etag)).json()).toMatchObject({
                code: 'config.unacknowledged_warnings'
            })

            const approved = await decide(admin, revisionId.toUpperCase(), 'approve', etag, {
                acknowledgeWarnings: true
            })
            expect(approved.status).toBe(200)
            expect(await approved.json()).toMatchObject({ status: 'published', number: 1 })
            expect(await (await call(owner, 'GET', '/web/config')).json()).toMatchObject({
                publishedBy: admin.id
            })
            expect(events.map((event) => event.type)).toEqual([
                'config.revision.submitted',
                'config.revision.approved',
                'config.revision.published'
            ])
            expect(events[0]).toMatchObject({ summary: { touchesProtected: true } })
            // The approval names the revision number and what was reviewed too.
            expect(events[1]).toMatchObject({ number: 1, summary: { touchesProtected: true } })
            expect(events[2]).toMatchObject({ number: 1, actor: `user:${admin.id}` })
        })

        it.each(['approve', 'reject'] as const)(
            'authorizes %s before pulling a streaming body',
            async (decision) => {
                const owner = person('owner')
                const admin = person('admin')
                await create(owner)
                const { revisionId, etag } = await submit(owner, withProduction())
                const request = async (headers: Record<string, string>, size: number) => {
                    let pulled = false
                    const body = new ReadableStream(
                        {
                            pull(controller) {
                                pulled = true
                                controller.enqueue(new Uint8Array(size))
                                controller.close()
                            }
                        },
                        { highWaterMark: 0 }
                    )
                    const response = await app.request(
                        `${BASE}/api/v1/projects/web/config/revisions/${revisionId}/${decision}`,
                        {
                            method: 'POST',
                            headers: { ...headers, 'if-match': etag },
                            body,
                            duplex: 'half'
                        } as RequestInit
                    )
                    return { status: response.status, pulled }
                }
                const oversize = 1024 * 1024
                expect(await request({}, oversize)).toEqual({ status: 401, pulled: false })
                expect(await request(person('member').headers, oversize)).toEqual({
                    status: 403,
                    pulled: false
                })
                if (decision === 'approve') {
                    expect(await request(owner.headers, oversize)).toEqual({ status: 403, pulled: false })
                }
                expect(await request(admin.headers, oversize)).toEqual({ status: 413, pulled: true })
                expect(await tagOf(owner)).toBe(etag)
            }
        )

        it.each(['missing', 'changed', 'read error'] as const)(
            'does not approve when the published base is %s',
            async (failure) => {
                const owner = person('owner')
                const admin = person('admin')
                await create(owner)
                await write(owner, documentOf())
                const first = await publish(owner, await tagOf(owner))
                expect(first.status).toBe(200)
                const { revisionId: baseId } = (await first.json()) as { revisionId: string }
                expect((await write(owner, withProduction(), undefined, 'web', baseId)).ok).toBe(true)
                const { revisionId, etag } = await submit(owner, withProduction())
                app = build({
                    getRevision: async (id, scope) => {
                        if (id !== baseId) return store.getRevision(id, scope)
                        if (failure === 'read error') throw new Error('test base read failed')
                        return undefined
                    },
                    findProject: async (...args) => {
                        const project = await store.findProject(...args)
                        return failure === 'changed' && project
                            ? { ...project, publishedRevisionId: ids.next() }
                            : project
                    }
                })
                const preview = await call(admin, 'POST', '/web/config/validate', {})
                expect(preview.status).toBe(failure === 'read error' ? 503 : 409)
                const refused = await decide(admin, revisionId, 'approve', etag, {
                    acknowledgeWarnings: true
                })
                expect(refused.status).toBe(failure === 'read error' ? 503 : 409)
                expect(await refused.json()).toMatchObject({
                    code:
                        failure === 'changed'
                            ? 'config.rebase_required'
                            : failure === 'missing'
                              ? 'config.base_unavailable'
                              : 'config.base_read_unavailable'
                })
                expect(await tagOf(owner)).toBe(etag)
                expect(await store.getRevision(revisionId)).toMatchObject({ status: 'pending_approval' })
                expect(await (await call(owner, 'GET', '/web/config')).json()).toMatchObject({
                    revisionId: baseId
                })
                expect(events.map(({ type }) => type)).toEqual([
                    'config.revision.published',
                    'config.revision.submitted'
                ])
            }
        )

        it('checks a stored preview only when its requested ETag still matches', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            const { revisionId, etag } = await submit(owner, withProduction())
            const preview = (tag: string) =>
                call(admin, 'POST', '/web/config/validate', {}, { 'if-match': tag })
            expect(await (await preview(etag)).json()).toMatchObject({ valid: true })
            expect(
                (
                    await call(
                        admin,
                        'POST',
                        '/web/config/validate',
                        { document: documentOf() },
                        { 'if-match': etag }
                    )
                ).status
            ).toBe(422)
            expect((await decide(admin, revisionId, 'reject', etag, { reason: 'Edit it' })).status).toBe(200)
            const stale = await preview(etag)
            expect(stale.status).toBe(412)
            expect(stale.headers.get('etag')).toBe(await tagOf(owner))
        })

        it('approves against the stored base and records the protected changes', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            await write(owner, documentOf())
            const first = await publish(owner, await tagOf(owner))
            expect(first.status).toBe(200)
            const { revisionId: baseId } = (await first.json()) as { revisionId: string }
            expect((await write(owner, withProduction(), undefined, 'web', baseId)).ok).toBe(true)
            const { revisionId, etag } = await submit(owner, withProduction())
            const approved = await decide(admin, revisionId, 'approve', etag, { acknowledgeWarnings: true })
            expect(approved.status).toBe(200)
            expect(await store.getRevision(revisionId)).toMatchObject({
                number: 2,
                baseRevisionId: baseId,
                status: 'published',
                changeSummary: { touchesProtected: true }
            })
        })

        it('approves only the version the approver reviewed, not one resubmitted since', async () => {
            const owner = person('owner')
            const admin = person('admin')
            const approver = person('admin')
            await create(owner)
            const reviewed = await submit(owner, withProduction())

            await decide(admin, reviewed.revisionId, 'reject', reviewed.etag, { reason: 'Rename it' })
            const resubmitted = await submit(
                owner,
                documentOf('web', (document) => {
                    document.environments.push({
                        id: 'production',
                        name: 'Prod',
                        protected: true,
                        policies: { approvals: { required: 1 } }
                    })
                })
            )
            expect(resubmitted.revisionId).toBe(reviewed.revisionId)

            const stale = await decide(approver, reviewed.revisionId, 'approve', reviewed.etag, {
                acknowledgeWarnings: true
            })
            expect(stale.status).toBe(412)
            expect((await call(owner, 'GET', '/web/config')).status).toBe(404)
        })

        it('does not let someone who edited the revision approve it, even after another submitted it', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            await write(owner, documentOf())
            await write(admin, withProduction(), await tagOf(admin))

            const submitted = await publish(owner, await tagOf(owner))
            const { revisionId } = (await submitted.json()) as { revisionId: string }

            expect(
                (
                    await decide(admin, revisionId, 'approve', await tagOf(admin), {
                        acknowledgeWarnings: true
                    })
                ).status
            ).toBe(403)
        })

        it('sends a rejected revision back to draft, with the reason', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            const { revisionId, etag } = await submit(owner, withProduction())

            expect((await decide(admin, revisionId, 'reject', etag)).status).toBe(422)
            expect((await decide(admin, revisionId, 'reject', undefined, { reason: 'x' })).status).toBe(428)

            // 2,000 characters fit even escaped as \uXXXX; more is refused as too long, then too large.
            expect(
                (await decide(admin, revisionId, 'reject', etag, { reason: 'x'.repeat(2001) })).status
            ).toBe(422)
            const huge = await decide(admin, revisionId, 'reject', etag, { reason: 'x'.repeat(30_000) })
            expect(huge.status).toBe(413)
            expect(await huge.json()).toMatchObject({ code: 'request.too_large' })
            expect((await decide(admin, revisionId, 'reject', etag, { reason: 'No\u0000' })).status).toBe(422)

            const rejected = await decide(admin, revisionId, 'reject', etag, {
                reason: 'Production needs two approvals'
            })
            expect(rejected.status).toBe(200)
            expect(events.at(-1)).toMatchObject({
                type: 'config.revision.changes_requested',
                reason: 'Production needs two approvals'
            })
            expect(await (await call(owner, 'GET', '/web/config/draft')).json()).toMatchObject({
                status: 'draft',
                draftVersion: 2,
                rejection: { reason: 'Production needs two approvals', by: admin.id, at: now.toISOString() },
                changeSummary: null
            })

            // Submitted again, it no longer carries the old answer.
            await publish(owner, await tagOf(owner))
            expect(await (await call(owner, 'GET', '/web/config/draft')).json()).toMatchObject({
                status: 'pending_approval',
                rejection: null
            })
            // The ETag the rejecter used names a version that is gone.
            expect((await decide(admin, revisionId, 'approve', etag)).status).toBe(412)
        })

        it('hides a credential in a reason sent back, in the event and the stored rejection', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            const { revisionId, etag } = await submit(owner, withProduction())
            const token = `ghp_${'a'.repeat(36)}`

            const rejected = await decide(admin, revisionId, 'reject', etag, {
                reason: `Use ${token} instead`
            })

            expect(rejected.status).toBe(200)
            const event = events.at(-1)
            expect(event?.type).toBe('config.revision.changes_requested')
            expect(event?.reason).toBeDefined()
            expect(event?.reason).not.toContain(token)
            const draft = (await (await call(owner, 'GET', '/web/config/draft')).json()) as {
                rejection: { reason: string }
            }
            expect(draft.rejection.reason).toBe(event?.reason)
            expect(draft.rejection.reason).not.toContain(token)
        })
    })
    describe('withdrawing, and what If-Match and bodies may be', () => {
        it('lets the author withdraw a submitted revision, which is not a review', async () => {
            const owner = person('owner')
            await create(owner)
            const { revisionId, etag } = await submit(owner, withProduction())

            const withdrawn = await call(
                owner,
                'POST',
                `/web/config/revisions/${revisionId}/reject`,
                undefined,
                {
                    'if-match': etag
                }
            )
            expect(withdrawn.status).toBe(200)
            expect(await withdrawn.json()).toMatchObject({ status: 'draft', withdrawn: true })
            expect(await (await call(owner, 'GET', '/web/config/draft')).json()).toMatchObject({
                status: 'draft',
                rejection: null
            })
            expect(events.at(-1)).toMatchObject({
                type: 'config.revision.withdrawn',
                actor: `user:${owner.id}`
            })
        })

        it('takes a 2,000-character reason even when the client escapes every character', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            const { revisionId, etag } = await submit(owner, withProduction())

            // Thai escaped as \uXXXX: 6 bytes a character, over 8 KB in all.
            const escaped = await app.request(
                `${BASE}/api/v1/projects/web/config/revisions/${revisionId}/reject`,
                {
                    method: 'POST',
                    headers: { ...admin.headers, 'content-type': 'application/json', 'if-match': etag },
                    body: `{"reason":"${'\\u0e01'.repeat(2000)}"}`
                }
            )
            expect(escaped.status).toBe(200)
            expect(
                (
                    (await (await call(owner, 'GET', '/web/config/draft')).json()) as {
                        rejection: { reason: string }
                    }
                ).rejection.reason
            ).toBe('\u0e01'.repeat(2000))
        })

        it('takes only the exact ETag, and an empty body where nothing in it is required', async () => {
            const owner = person('owner')
            await create(owner)

            expect(
                (await call(owner, 'PUT', '/web/config/draft', { document: {}, baseRevisionId: '' })).status
            ).toBe(422)

            const { id } = (await (await write(owner, documentOf())).json()) as { id: string }

            for (const etag of [`W/"${id}.1"`, `"${id}.01"`, '*']) {
                const refused = await write(owner, documentOf(), etag)

                expect(refused.status, etag).toBe(400)
                expect(await refused.json()).toMatchObject({ detail: expect.stringContaining('not a weak') })
            }

            const bare = await app.request(`${BASE}/api/v1/projects/web/config/publish`, {
                method: 'POST',
                headers: { ...owner.headers, 'if-match': `"${id}.1"` }
            })
            // Nothing required: the warnings are what stops it, not the missing body.
            expect(await bare.json()).toMatchObject({ code: 'config.unacknowledged_warnings' })
        })

        it('stores a draft as deep as a document may be, counting objects and lists as parseConfig does', async () => {
            const owner = person('owner')
            await create(owner)
            // Objects down to level 32 under the document, and a string at level 33 that parseConfig takes.
            let leaf: unknown = 'deep'
            for (let level = 0; level < 32; level++) {
                leaf = { a: leaf }
            }

            expect((await write(owner, { a: leaf })).status).toBe(201)
        })
    })

    describe('what only a race or a stale read produces', () => {
        it('opens a draft only on the published revision the writer read', async () => {
            const owner = person('owner')
            await create(owner)

            const unsaid = await call(owner, 'PUT', '/web/config/draft', { document: documentOf() })
            expect(unsaid.status).toBe(422)
            expect(await unsaid.json()).toMatchObject({
                errors: [expect.objectContaining({ pointer: '/baseRevisionId' })]
            })

            await write(owner, documentOf())
            await publish(owner, await tagOf(owner))
            const { revisionId } = (await (await call(owner, 'GET', '/web/config')).json()) as {
                revisionId: string
            }

            // Read before revision 1 was published: writing it now would undo revision 1 unseen.
            const stale = await write(owner, documentOf(), undefined, 'web', null)
            expect(stale.status).toBe(409)
            expect(await stale.json()).toMatchObject({ code: 'config.rebase_required' })

            expect(
                (await write(owner, documentOf(), undefined, 'web', revisionId.toUpperCase())).status
            ).toBe(201)
        })

        it('refuses a draft nested deeper than any document, without overflowing', async () => {
            const owner = person('owner')
            await create(owner)

            for (const depth of [40, 100_000]) {
                // Sent as text: building it with JSON.stringify would overflow here first.
                const refused = await app.request(`${BASE}/api/v1/projects/web/config/draft`, {
                    method: 'PUT',
                    headers: { ...owner.headers, 'content-type': 'application/json' },
                    body: `{"baseRevisionId":null,"document":{"a":${'['.repeat(depth)}${']'.repeat(depth)}}}`
                })

                expect(refused.status, String(depth)).toBe(422)
                expect(await refused.json()).toMatchObject({
                    detail: expect.stringContaining('levels deep'),
                    words: { id: 'validation.failed.draft_depth' }
                })
            }
        })

        it('answers a draft opened or published by someone else in between', async () => {
            const owner = person('owner')
            await create(owner)
            const existing = (await (await write(owner, documentOf())).json()) as { id: string }
            const row = await store.getRevision(existing.id)
            await call(owner, 'DELETE', '/web/config/draft', undefined, { 'if-match': `"${existing.id}.1"` })

            const opened = build({
                openDraft: async () => ({ created: false, reason: 'open', existing: row as never })
            })
            const blind = await opened.request(`${BASE}/api/v1/projects/web/config/draft`, {
                method: 'PUT',
                headers: { ...owner.headers, 'content-type': 'application/json' },
                body: JSON.stringify({ document: {}, baseRevisionId: null })
            })
            expect(blind.status).toBe(428)
            expect(blind.headers.get('etag')).toBe(`"${existing.id}.1"`)

            const published = build({
                openDraft: async () => ({ created: false, reason: 'rebase', publishedRevisionId: null })
            })
            const rebased = await published.request(`${BASE}/api/v1/projects/web/config/draft`, {
                method: 'PUT',
                headers: { ...owner.headers, 'content-type': 'application/json' },
                body: JSON.stringify({ document: {}, baseRevisionId: null })
            })
            expect(await rebased.json()).toMatchObject({ code: 'config.rebase_required' })
        })

        it('says the draft is waiting for approval when a submit wins the race', async () => {
            const owner = person('owner')
            await create(owner)
            const etag = (await write(owner, documentOf())).headers.get('etag') as string
            const draft = (await store.getOpenRevision(
                (
                    await store.findProject(org, 'web')
                )?.id as string
            )) as RevisionRow
            let reads = 0
            const racing = build({
                // The route reads the draft, then someone submits it before the save lands.
                getOpenRevision: async () =>
                    reads++ === 0 ? draft : { ...draft, status: 'pending_approval' },
                saveDraft: async () => undefined,
                discardDraft: async () => false
            })
            const send = (method: string) =>
                racing.request(`${BASE}/api/v1/projects/web/config/draft`, {
                    method,
                    headers: { ...owner.headers, 'content-type': 'application/json', 'if-match': etag },
                    ...(method === 'PUT' && { body: JSON.stringify({ document: {} }) })
                })

            expect(await (await send('PUT')).json()).toMatchObject({ code: 'config.pending_approval' })
            reads = 0
            expect(await (await send('DELETE')).json()).toMatchObject({ code: 'config.pending_approval' })
        })

        it('answers a publish that lost to another publish, and an approval whose slug was taken since', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            await write(owner, documentOf())

            const lost = build({ publish: async () => ({ published: false, reason: 'rebase' }) })
            const refused = await lost.request(`${BASE}/api/v1/projects/web/config/publish`, {
                method: 'POST',
                headers: {
                    ...owner.headers,
                    'content-type': 'application/json',
                    'if-match': await tagOf(owner)
                },
                body: JSON.stringify({ acknowledgeWarnings: true })
            })
            expect(await refused.json()).toMatchObject({ code: 'config.rebase_required' })

            await call(owner, 'DELETE', '/web/config/draft', undefined, { 'if-match': await tagOf(owner) })
            const { revisionId, etag } = await submit(owner, withProduction('shop'))
            await create(owner, 'shop')

            const taken = await decide(admin, revisionId, 'approve', etag, { acknowledgeWarnings: true })
            expect(taken.status).toBe(409)
            // A pending revision cannot be edited: the approver sends it back.
            expect(await taken.json()).toMatchObject({
                code: 'project.slug_taken',
                hint: expect.stringContaining('Reject the revision')
            })
        })

        it('refuses a body that is not JSON, or too large', async () => {
            const owner = person('owner')
            await create(owner)

            const garbled = await app.request(`${BASE}/api/v1/projects/web/config/validate`, {
                method: 'POST',
                headers: { ...owner.headers, 'content-type': 'application/json' },
                body: '{not json'
            })
            expect(garbled.status).toBe(422)

            const huge = await call(owner, 'POST', '', { slug: 'big', name: 'x'.repeat(5000) })
            expect(huge.status).toBe(413)
            expect(await huge.json()).toMatchObject({ code: 'request.too_large' })
        })
    })

    describe('POST …/config/revisions/{revisionId}/restore-draft', () => {
        /** Revision 1 named One, then revision 2 named Two. */
        async function twice(who: Who) {
            await create(who)
            const first = await published(who, named('One'), null)
            const second = await published(who, named('Two'), first)
            events.length = 0
            return { first, second }
        }

        const restore = (who: Who, revisionId: string, baseRevisionId: string, ref = 'web') =>
            call(who, 'POST', `/${ref}/config/revisions/${revisionId}/restore-draft`, { baseRevisionId })

        const hasDraft = async (who: Who) => (await call(who, 'GET', '/web/config/draft')).status !== 404

        it('opens an older revision as the draft, which is then published like any other', async () => {
            const owner = person('owner')
            const { first, second } = await twice(owner)

            const restored = await restore(owner, first, second)

            expect(restored.status).toBe(201)
            const draft = (await restored.json()) as { id: string }
            expect(restored.headers.get('etag')).toBe(`"${draft.id}.1"`)
            expect(draft).toMatchObject({
                status: 'draft',
                draftVersion: 1,
                baseRevisionId: second,
                editors: [owner.id],
                document: { project: { slug: 'web', name: 'One' } }
            })
            expect(draft).not.toHaveProperty('slugKept')
            expect(await (await call(owner, 'GET', '/web/config')).json()).toMatchObject({ number: 2 })

            const done = await publish(owner, `"${draft.id}.1"`)

            expect(await done.json()).toMatchObject({ status: 'published', number: 3 })
            expect(await (await call(owner, 'GET', '/web/config')).json()).toMatchObject({
                revisionId: draft.id,
                document: { project: { name: 'One' } }
            })
            expect(events.map(({ type }) => type)).toEqual([
                'config.revision.restored',
                'config.revision.published'
            ])
            expect(events[0]).toEqual({
                type: 'config.revision.restored',
                orgId: org,
                projectId: expect.any(String),
                revisionId: draft.id,
                actor: `user:${owner.id}`,
                source: { revisionId: first, number: 1 },
                ip: null,
                userAgent: null
            })
        })

        it('keeps the current slug, and says that the old document had another', async () => {
            const owner = person('owner')
            await create(owner)
            const first = await published(owner, documentOf('web'), null)
            const second = await published(owner, documentOf('shop'), first)
            const expected = {
                document: { project: { slug: 'shop' } },
                slugKept: { slug: 'shop', inRevision: 'web' }
            }

            const restored = await restore(owner, first, second, 'shop')
            const again = await restore(owner, first, second, 'shop')

            expect([restored.status, again.status]).toEqual([201, 200])
            expect(await restored.json()).toMatchObject(expected)
            expect(await again.json()).toMatchObject(expected)
        })

        it('answers the same request again with the draft it opened, while nobody has touched it', async () => {
            const owner = person('owner')
            const admin = person('admin')
            const { first, second } = await twice(owner)
            const opened = await restore(owner, first, second)
            const etag = opened.headers.get('etag') as string

            const again = await restore(owner, first, second)

            expect(again.status).toBe(200)
            expect(again.headers.get('etag')).toBe(etag)
            expect(await again.json()).toEqual(await opened.json())
            // The repeat says it again: the first may have ended before it could.
            expect(events.map(({ type }) => type)).toEqual(Array(2).fill('config.revision.restored'))
            // Not theirs, or not what they ask for now: a draft is open.
            expect(await codeOf(await restore(admin, first, second))).toBe('config.draft_open')
            expect(await codeOf(await restore(owner, second, second))).toBe('config.draft_open')

            expect((await write(owner, named('One'), etag)).status).toBe(200)
            expect(await codeOf(await restore(owner, first, second))).toBe('config.draft_open')
        })

        it('emits the event on the repeat when the first answer was lost after the write', async () => {
            const owner = person('owner')
            const { first, second } = await twice(owner)
            app = build(
                {
                    openDraft: async (input) => {
                        const opened = await store.openDraft(input)
                        if (opened.created) throw new Error('the answer was lost')
                        return opened
                    }
                },
                undefined,
                { error: () => {} }
            )

            expect((await restore(owner, first, second)).status).toBe(500)
            expect(events).toEqual([])
            const again = await restore(owner, first, second)

            expect(again.status).toBe(200)
            expect(events).toMatchObject([
                {
                    type: 'config.revision.restored',
                    revisionId: ((await again.json()) as { id: string }).id,
                    source: { revisionId: first, number: 1 }
                }
            ])
        })

        it.each([
            ['once more when nothing was published', 1, 201],
            ['no more than twice', 2, 409]
        ])('asks for the draft %s after one in the way is gone', async (_, gone, status) => {
            const owner = person('owner')
            const { first, second } = await twice(owner)
            let asked = 0
            app = build({
                openDraft: async (input) =>
                    ++asked <= gone
                        ? { created: false, reason: 'rebase', publishedRevisionId: second }
                        : store.openDraft(input)
            })

            const answer = await restore(owner, first, second)

            expect(answer.status).toBe(status)
            expect(asked).toBe(2)
            expect(events).toHaveLength(status === 201 ? 1 : 0)
        })

        it('restores nothing twice once the restored draft is published', async () => {
            const owner = person('owner')
            const { first, second } = await twice(owner)
            const opened = await restore(owner, first, second)
            expect((await publish(owner, opened.headers.get('etag') as string)).status).toBe(200)

            const again = await restore(owner, first, second)

            expect(again.status).toBe(409)
            expect(await codeOf(again)).toBe('config.rebase_required')
            expect(await hasDraft(owner)).toBe(false)
        })

        it('never overwrites an open draft, nor one waiting for approval', async () => {
            const owner = person('owner')
            const { first, second } = await twice(owner)
            await write(owner, named('Three'), undefined, 'web', second)
            const etag = await tagOf(owner)

            const refused = await restore(owner, first, second)

            expect(refused.status).toBe(409)
            expect(refused.headers.get('etag')).toBe(etag)
            expect(await refused.json()).toMatchObject({ code: 'config.draft_open', draftVersion: 1 })
            expect(await tagOf(owner)).toBe(etag)
            // A draft is no part of the history.
            expect((await restore(owner, etag.slice(1).split('.')[0] as string, second)).status).toBe(404)

            await write(owner, withProduction(), etag)
            expect((await publish(owner, await tagOf(owner))).status).toBe(202)
            expect(await codeOf(await restore(owner, first, second))).toBe('config.pending_approval')
        })

        it('holds a restore that touches a protected environment for someone else', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            const first = await published(owner, documentOf(), null)
            await write(owner, withProduction(), undefined, 'web', first)
            expect((await publish(owner, await tagOf(owner))).status).toBe(202)
            const added = (await tagOf(owner)).slice(1).split('.')[0] as string
            const yes = { acknowledgeWarnings: true }
            expect((await decide(admin, added, 'approve', await tagOf(owner), yes)).status).toBe(200)

            const opened = await restore(owner, first, added)
            const draft = (await opened.json()) as { id: string }
            const submitted = await publish(owner, opened.headers.get('etag') as string)

            expect(submitted.status).toBe(202)
            const own = await decide(owner, draft.id, 'approve', await tagOf(owner), yes)
            expect(await codeOf(own)).toBe('approval.self_approval')
            const approved = await decide(admin, draft.id, 'approve', await tagOf(owner), yes)
            expect(await approved.json()).toMatchObject({ status: 'published', number: 3 })
        })

        it('refuses a stale or missing base, and what is not in this project’s history', async () => {
            const owner = person('owner')
            const { first, second } = await twice(owner)
            await create(owner, 'other')
            await write(owner, documentOf('other'), undefined, 'other')
            const tag = (await call(owner, 'GET', '/other/config/draft')).headers.get('etag') as string
            const elsewhere = tag.slice(1).split('.')[0] as string
            await call(
                owner,
                'POST',
                '/other/config/publish',
                { acknowledgeWarnings: true },
                { 'if-match': tag }
            )

            expect(await codeOf(await restore(owner, first, first))).toBe('config.rebase_required')
            for (const body of [undefined, {}, { baseRevisionId: null }, { baseRevisionId: second, to: 1 }]) {
                const path = `/web/config/revisions/${first}/restore-draft`
                expect((await call(owner, 'POST', path, body)).status, JSON.stringify(body)).toBe(422)
            }
            for (const id of [ids.next(), 'not-an-id', elsewhere]) {
                expect((await restore(owner, id, second)).status, id).toBe(404)
            }
            expect(await hasDraft(owner)).toBe(false)
        })

        it('says nothing of the draft to someone who may no longer configure the project', async () => {
            const owner = person('owner')
            const { first, second } = await twice(owner)
            expect((await restore(owner, first, second)).status).toBe(201)
            const caller = people.get(owner.id)
            if (!caller) throw new Error('test owner is missing')
            caller.roles[org] = 'member'

            const refused = await restore(owner, first, second)

            expect(refused.status).toBe(403)
            expect(await codeOf(refused)).toBe('auth.forbidden')
            expect(refused.headers.get('etag')).toBeNull()
        })

        it('opens nothing for a caller who loses access while sending', async () => {
            const owner = person('owner')
            const { first, second } = await twice(owner)
            const caller = people.get(owner.id)
            if (!caller) throw new Error('test owner is missing')
            const body = new ReadableStream(
                {
                    pull(controller) {
                        caller.roles[org] = 'member'
                        controller.enqueue(new TextEncoder().encode(`{"baseRevisionId":"${second}"}`))
                        controller.close()
                    }
                },
                { highWaterMark: 0 }
            )

            const response = await app.request(
                `${BASE}/api/v1/projects/web/config/revisions/${first}/restore-draft`,
                { method: 'POST', headers: owner.headers, body, duplex: 'half' } as RequestInit
            )

            expect(response.status).toBe(403)
            expect(await hasDraft(person('owner'))).toBe(false)
            expect(events).toEqual([])
        })

        it.each([
            ['is not there', null],
            ['has no project', { schemaVersion: SCHEMA_VERSION }],
            ['has no object for a project', { schemaVersion: SCHEMA_VERSION, project: 'web' }]
        ])('opens nothing from a stored document that %s', async (_, document) => {
            const owner = person('owner')
            const { first, second } = await twice(owner)
            const hash = await documentHash(document)
            app = build({
                getRevision: async (...args) => {
                    const revision = await store.getRevision(...args)
                    return revision && { ...revision, document, documentHash: hash }
                }
            })

            const refused = await restore(owner, first, second)

            expect(refused.status).toBe(409)
            expect(await codeOf(refused)).toBe('config.unreadable')
            expect(await hasDraft(owner)).toBe(false)
            expect(events).toEqual([])
        })

        const nested = () => {
            let value: unknown = 'leaf'
            for (let depth = 0; depth < 100_000; depth++) value = [value]
            return value
        }

        it.each([
            ['does not match its hash', () => named('Changed in the database')],
            ['is nested too deeply to be hashed', nested]
        ])('never restores a stored document that %s, and logs that', async (_, changed) => {
            const owner = person('owner')
            const { first, second } = await twice(owner)
            const logged: unknown[] = []
            app = build(
                {
                    getRevision: async (...args) => {
                        const revision = await store.getRevision(...args)
                        return revision && { ...revision, document: changed() }
                    }
                },
                undefined,
                { error: (...line) => logged.push(line) }
            )

            const refused = await restore(owner, first, second)

            expect(refused.status).toBe(409)
            expect(await codeOf(refused)).toBe('config.unreadable')
            expect(logged).toEqual([
                [
                    { orgId: org, projectId: expect.any(String), revisionId: first },
                    'a stored revision does not match its hash'
                ]
            ])
            expect(await hasDraft(owner)).toBe(false)
            expect(events).toEqual([])
        })

        it('refuses a revision written by a newer Grant', async () => {
            const owner = person('owner')
            const { first, second } = await twice(owner)
            const later = { ...documentOf(), schemaVersion: SCHEMA_VERSION + 1 }
            app = build({
                getRevision: async (...args) => {
                    const revision = await store.getRevision(...args)
                    return (
                        revision && { ...revision, document: later, documentHash: await documentHash(later) }
                    )
                }
            })

            const refused = await restore(owner, first, second)

            expect(refused.status).toBe(409)
            expect(await refused.json()).toMatchObject({
                code: 'config.unreadable',
                detail: expect.stringContaining('newer than this server supports'),
                words: { id: 'config.unreadable.newer' }
            })
            expect(await hasDraft(owner)).toBe(false)
        })

        it.each([
            [
                'the revision cannot be read',
                {
                    getRevision: async () => {
                        throw new Error('the database is away')
                    }
                },
                503,
                'config.revision_unavailable'
            ],
            [
                'someone publishes before the draft is written',
                {
                    openDraft: async () => ({
                        created: false as const,
                        reason: 'rebase' as const,
                        publishedRevisionId: null
                    })
                },
                409,
                'config.rebase_required'
            ]
        ])('opens nothing when %s', async (_, broken, status, code) => {
            const owner = person('owner')
            const { first, second } = await twice(owner)
            app = build(broken)

            const refused = await restore(owner, first, second)

            expect(refused.status).toBe(status)
            expect(await codeOf(refused)).toBe(code)
            expect(events).toEqual([])
        })
    })

    describe('a passkey confirmation to publish a protected change', () => {
        const WINDOW = SESSION.freshSeconds * 1000
        const DAY = 24 * 60 * 60_000
        const yes = { acknowledgeWarnings: true }
        const ages = [
            ['just now', 200, 0],
            ['exactly 5 minutes ago', 200, WINDOW],
            ['just over 5 minutes ago', 403, WINDOW + 1]
        ] as const

        const signedInAgo = (who: { id: string }, age: number) => {
            const found = people.get(who.id)
            if (!found) throw new Error('the person is missing')
            found.signedInAt = new Date(now.getTime() - age)
        }

        async function project() {
            const found = await store.findProject(org, 'web')
            if (!found) throw new Error('the project is missing')
            return found
        }

        /** Everything that a refusal is to leave alone. */
        async function state(who: Who) {
            const { id, publishedRevisionId } = await project()
            const open = await store.getOpenRevision(id)
            return { publishedRevisionId, open, etag: await tagOf(who), events: [...events] }
        }

        /** Held as the submit of someone who may configure and not publish would hold it: no role is so today. */
        async function hold(by: string) {
            const draft = await store.getOpenRevision((await project()).id)
            if (!draft) throw new Error('there is no draft to hold')
            const summary = { added: 0, removed: 0, changed: 1, touchesProtected: false }
            expect(await store.requestApproval(draft.id, draft.draftVersion, summary, now, by)).toBe(true)
            return draft.id
        }

        /** The app, reading this in place of what the revision holds. */
        const reading = (revisionId: string, document: unknown) =>
            build({
                getRevision: async (...args) => {
                    const revision = await store.getRevision(...args)
                    return revision?.id === revisionId ? { ...revision, document } : revision
                }
            })

        it.each(ages)('on approval, answers a sign-in of %s with %i', async (_, status, age) => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            const { revisionId, etag } = await submit(owner, withProduction())
            signedInAgo(admin, age)

            expect((await decide(admin, revisionId, 'approve', etag, yes)).status).toBe(status)
        })

        it('changes nothing when it asks, and takes the same request once signed in', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            const { revisionId, etag } = await submit(owner, withProduction())
            signedInAgo(admin, WINDOW + 1)
            const before = await state(owner)

            const refused = await decide(admin, revisionId, 'approve', etag, yes)

            expect(refused.status).toBe(403)
            expect(await refused.json()).toMatchObject({
                code: 'auth.step_up_required',
                title: 'Confirm with your passkey',
                detail: 'Publishing a change that can affect a protected environment needs a passkey confirmation from the last 5 minutes. Confirm with your passkey, then send the request again.'
            })
            expect(await state(owner)).toEqual(before)

            signedInAgo(admin, 0)
            const approved = await decide(admin, revisionId, 'approve', etag, yes)
            expect(await approved.json()).toMatchObject({ status: 'published', revisionId })
        })

        it.each([
            ['a confirmation', 'confirmation', 'auth.step_up_required', 'Confirm with your passkey'],
            ['a passkey', 'passkey', 'auth.passkey_required', 'you have no passkey yet'],
            [
                'a server that takes one',
                { unavailable: 'passkeys are turned off (GRANT_AUTH_PASSKEY=false)' },
                'auth.passkey_unavailable',
                'passkeys are turned off (GRANT_AUTH_PASSKEY=false)'
            ]
        ] as const)(
            'refuses a provider sign-in made just now, saying it lacks %s',
            async (_, lacks, code, said) => {
                const owner = person('owner')
                const admin = person('admin')
                await create(owner)
                const { revisionId, etag } = await submit(owner, withProduction())
                const found = people.get(admin.id)
                if (!found) throw new Error('the person is missing')
                found.passkeyAt = null
                found.lacks = lacks
                const before = await state(owner)

                const refused = await decide(admin, revisionId, 'approve', etag, yes)

                expect(refused.status).toBe(403)
                const answer = (await refused.json()) as { words?: unknown }
                expect(answer).toMatchObject({ code, detail: expect.stringContaining(said) })
                // How fresh the confirmation has to be is said in the page's language too.
                if (code === 'auth.passkey_required') {
                    expect(answer.words).toEqual({
                        id: 'auth.passkey_required.config',
                        params: { minutes: 5 }
                    })
                }
                // Why this server takes none is its own to say, and is quoted as it said it.
                if (code === 'auth.passkey_unavailable') {
                    expect(answer.words).toEqual({
                        id: 'auth.passkey_unavailable.config',
                        params: { minutes: 5, why: said }
                    })
                }
                expect(await state(owner)).toEqual(before)
            }
        )

        it('says a slug is taken before it asks for a sign-in that would not help', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            await create(owner, 'shop')
            const taken = withProduction()
            taken.project.slug = 'shop'
            const { revisionId, etag } = await submit(owner, taken)
            signedInAgo(admin, WINDOW + 1)

            const refused = await decide(admin, revisionId, 'approve', etag, yes)

            expect(refused.status).toBe(409)
            expect(await codeOf(refused)).toBe('project.slug_taken')
        })

        it('takes the request once a person of several organizations has chosen this one again', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            const { revisionId, etag } = await submit(owner, withProduction())
            const found = people.get(admin.id)
            if (!found) throw new Error('the person is missing')
            found.roles[ids.next()] = 'member'
            const pinned = { ...admin, headers: { ...admin.headers, 'x-grant-organization': org } }
            const approve = (who: Who) => decide(who, revisionId, 'approve', etag, yes)
            signedInAgo(admin, WINDOW + 1)
            expect(await codeOf(await approve(pinned))).toBe('auth.step_up_required')

            // Signed in again: a new session, with none of the organizations chosen.
            signedInAgo(admin, 0)
            found.active = null
            // The header names the organization a request is meant for, and chooses none.
            expect(await codeOf(await approve(pinned))).toBe('auth.organization_changed')
            expect(await codeOf(await approve(admin))).toBe('auth.no_organization')
            const chosen = await app.request(`${BASE}/api/v1/me/active-org`, {
                method: 'POST',
                headers: { ...admin.headers, 'content-type': 'application/json' },
                body: JSON.stringify({ organizationId: org })
            })

            expect(chosen.status).toBe(200)
            expect((await approve(pinned)).status).toBe(200)
        })

        it('asks nothing of an old session where no protected environment is touched', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            signedInAgo(owner, DAY)
            signedInAgo(admin, DAY)
            const first = await published(owner, documentOf(), null)
            await write(owner, named('Renamed'), undefined, 'web', first)
            const held = await hold(owner.id)

            expect((await decide(admin, held, 'approve', await tagOf(owner), yes)).status).toBe(200)
        })

        it('asks nothing for what publishes nothing', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            signedInAgo(owner, DAY)
            signedInAgo(admin, DAY)
            const first = await published(owner, documentOf(), null)
            const submitted = async () => {
                const response = await publish(owner, await tagOf(owner))
                expect(response.status).toBe(202)
                return ((await response.json()) as { revisionId: string }).revisionId
            }

            expect((await write(owner, withProduction(), undefined, 'web', first)).status).toBe(201)
            const id = await submitted()
            // Withdrawn by its author, saved, submitted again, sent back, then discarded.
            expect((await decide(owner, id, 'reject', await tagOf(owner))).status).toBe(200)
            expect((await write(owner, withProduction(), await tagOf(owner))).status).toBe(200)
            await submitted()
            const reason = { reason: 'Not yet' }
            expect((await decide(admin, id, 'reject', await tagOf(owner), reason)).status).toBe(200)
            const tag = { 'if-match': await tagOf(owner) }
            expect((await call(owner, 'DELETE', '/web/config/draft', undefined, tag)).status).toBe(204)
            const path = `/web/config/revisions/${first}/restore-draft`
            expect((await call(owner, 'POST', path, { baseRevisionId: first })).status).toBe(201)
        })

        it('answers everything else first, so only who may publish it learns that it is protected', async () => {
            const owner = person('owner')
            const admin = person('admin')
            const member = person('member')
            await create(owner)
            const { revisionId, etag } = await submit(owner, withProduction())
            for (const who of [owner, admin, member]) signedInAgo(who, DAY)
            const approve = async (who: Who, tag?: string, body: unknown = yes) =>
                codeOf(await decide(who, revisionId, 'approve', tag, body))

            expect(await approve(member, etag)).toBe('auth.forbidden')
            expect(await codeOf(await publish(member, etag))).toBe('auth.forbidden')
            expect(await approve(owner, etag)).toBe('approval.self_approval')
            expect(await approve(admin)).toBe('config.draft_conflict')
            expect(await approve(admin, `"${revisionId}.9"`)).toBe('config.draft_conflict')
            expect(await approve(admin, etag, {})).toBe('config.unacknowledged_warnings')
        })

        it('asks when the published document cannot be read: what the change removes is unknown', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            const first = await published(owner, documentOf(), null)
            app = reading(first, { schemaVersion: SCHEMA_VERSION })
            await write(owner, named('Renamed'), undefined, 'web', first)
            const submitted = await publish(owner, await tagOf(owner))
            expect(submitted.status).toBe(202)
            const { revisionId } = (await submitted.json()) as { revisionId: string }
            signedInAgo(admin, DAY)

            const refused = await decide(admin, revisionId, 'approve', await tagOf(owner), yes)

            expect(await codeOf(refused)).toBe('auth.step_up_required')
        })

        it('judges the change against the base as it is on approval, not as it was on submit', async () => {
            const owner = person('owner')
            const admin = person('admin')
            await create(owner)
            const first = await published(owner, documentOf(), null)
            await write(owner, named('Renamed'), undefined, 'web', first)
            const held = await hold(owner.id)
            const etag = await tagOf(owner)
            signedInAgo(admin, DAY)
            // A waiting revision keeps anything else from being published, so the base changes underneath it:
            // one with production, which this revision would remove.
            app = reading(first, withProduction())

            expect(await codeOf(await decide(admin, held, 'approve', etag, yes))).toBe(
                'auth.step_up_required'
            )

            // Were the pointer to move, that is said first.
            app = build({
                findProject: async (...args) => {
                    const found = await store.findProject(...args)
                    return found && { ...found, publishedRevisionId: ids.next() }
                }
            })
            expect(await codeOf(await decide(admin, held, 'approve', etag, yes))).toBe(
                'config.rebase_required'
            )
        })

        describe('published directly, as an organization that turns approval off would have it', () => {
            beforeEach(() => {
                CHECK_CONTEXT.requireApprovalForProtectedScope = false
            })
            afterEach(() => {
                CHECK_CONTEXT.requireApprovalForProtectedScope = true
            })

            it.each(ages)('answers a sign-in of %s with %i', async (_, status, age) => {
                const owner = person('owner')
                await create(owner)
                await write(owner, withProduction())
                signedInAgo(owner, age)
                const before = await state(owner)

                const response = await publish(owner, before.etag)

                expect(response.status).toBe(status)
                if (status === 403) expect(await state(owner)).toEqual(before)
                else expect((await project()).publishedRevisionId).not.toBeNull()
            })

            it('reports the errors of a document before asking', async () => {
                const owner = person('owner')
                await create(owner)
                const broken = withProduction()
                broken.actions[0].availability.environments.push('nowhere')
                await write(owner, broken)
                signedInAgo(owner, DAY)

                expect(await codeOf(await publish(owner, await tagOf(owner)))).toBe('config.invalid')
            })
        })
    })

    describe('a URL written as a channel’s target', () => {
        const URL_ = 'https://chat.googleapis.com/v1/spaces/A/messages?key=k-31&token=t-31'
        const SECRETS = /k-31|t-31/
        const chat = ids.next()

        /** The connection the channels post through, once the organization is there. */
        const connect = () =>
            store.createConnection({
                id: chat,
                orgId: org,
                kind: 'google_chat',
                name: 'Chat',
                config: {},
                connectorVersion: '0.0.0',
                createdBy: ids.next(),
                now,
                secrets: []
            })
        const project = async (who: Who) => {
            const made = (await (await create(who)).json()) as { id: string }
            await connect()

            return made.id
        }

        /** A document whose channels have these targets, with ids `c0`, `c1` and so on. */
        const posting = (...channels: Array<[target: string, mode?: 'webhook']>) =>
            documentOf('web', (document) => {
                document.channels = channels.map(([target, mode], at) => ({
                    id: `c${at}`,
                    kind: 'google_chat',
                    connection: chat,
                    target,
                    ...(mode && { mode })
                }))
            })

        interface Refusal {
            code: string
            errors: Array<{ code: string; path: string; pointer: unknown[]; words: { id: string } }>
        }

        /** A project whose published configuration has the URL already, as one written before this. */
        async function publishedWithOne(who: Who & { id: string }) {
            const projectId = await project(who)
            await write(who, documentOf())
            const draft = (await store.getOpenRevision(projectId)) as RevisionRow
            const document = posting([URL_])

            await store.saveDraft({
                id: draft.id,
                document,
                schemaVersion: SCHEMA_VERSION,
                expectedVersion: draft.draftVersion,
                editorId: who.id,
                now
            })
            const config = parseConfig(document).config as NonNullable<
                ReturnType<typeof parseConfig>['config']
            >
            const done = await store.publish({
                id: draft.id,
                expectedStatus: 'draft',
                expectedVersion: draft.draftVersion + 1,
                document: config,
                documentHash: await documentHash(config),
                schemaVersion: SCHEMA_VERSION,
                changeSummary: summarizeChanges(diffConfig({}, config), undefined, config),
                projections: projectConfig(config),
                project: { slug: 'web', name: 'Web', icon: null, color: null, description: null },
                publishedBy: who.id,
                now
            })
            expect(done).toMatchObject({ published: true })

            return { projectId, revisionId: draft.id }
        }

        it('is refused as a draft is opened and as one is saved, and nothing of it is stored', async () => {
            const owner = person('owner')
            const projectId = await project(owner)

            const opened = await write(owner, posting([URL_]))

            expect(opened.status).toBe(422)
            const refusal = (await opened.json()) as Refusal
            expect(refusal).toMatchObject({
                code: 'config.target_refused',
                errors: [{ code: 'CFG-611', path: 'channels[c0].target', words: { id: 'CFG-611.url' } }]
            })
            expect(refusal.errors[0]?.pointer).toEqual(['channels', 0, 'target'])
            expect(JSON.stringify(refusal)).not.toMatch(SECRETS)
            expect(await store.getOpenRevision(projectId)).toBeUndefined()

            const clean = await write(owner, posting(['spaces/AAAA']))
            expect(clean.status).toBe(201)
            const saved = await write(owner, posting(['spaces/AAAA'], [URL_]), clean.headers.get('etag'))

            expect([saved.status, await codeOf(saved)]).toEqual([422, 'config.target_refused'])
            const draft = await store.getOpenRevision(projectId)
            expect([draft?.draftVersion, JSON.stringify([draft, events])]).toEqual([
                1,
                expect.not.stringMatching(SECRETS)
            ])
        })

        it('is refused in webhook mode too, and so is a token alone or a wrong shape', async () => {
            const owner = person('owner')
            await create(owner)

            const response = await write(
                owner,
                posting([URL_, 'webhook'], ['AbC-t-31', 'webhook'], ['AbC-t-31'], [encodeURIComponent(URL_)])
            )

            expect(response.status).toBe(422)
            const refusal = (await response.json()) as Refusal
            expect(refusal.errors.map(({ words }) => words.id)).toEqual([
                'CFG-611.url_webhook',
                'CFG-611.secret',
                'CFG-611.space',
                'CFG-611.url'
            ])
            expect(JSON.stringify(refusal)).not.toMatch(SECRETS)
        })

        it.each([
            ['a space with a blank after it', 'spaces/AAAA ', undefined],
            ['a secret’s name with a blank before it', ' RELEASE_HOOK_URL', 'webhook']
        ] as const)('saves %s, which is read without it', async (_, target, mode) => {
            const owner = person('owner')
            await project(owner)

            const opened = await write(owner, posting([target, mode]))

            expect(opened.status).toBe(201)
            const saved = await write(owner, posting([target, mode]), opened.headers.get('etag'))
            expect(saved.status).toBe(200)
        })

        it('saves a target of null, which is none yet', async () => {
            const owner = person('owner')
            await create(owner)

            const saved = await write(owner, { channels: [{ id: 'c0', kind: 'google_chat', target: null }] })

            expect(saved.status).toBe(201)
        })

        it.each([
            ['a list that holds one', [URL_], 'CFG-611.url'],
            ['an object that holds one', { url: URL_ }, 'CFG-611.url'],
            ['a number', 7, 'CFG-611.text']
        ])('refuses a target that is not text but %s', async (_, target, id) => {
            const owner = person('owner')
            const projectId = await project(owner)

            const response = await write(owner, { channels: [{ id: 'c0', kind: 'google_chat', target }] })

            const refusal = (await response.json()) as Refusal
            expect([response.status, refusal.errors[0]?.words.id]).toEqual([422, id])
            expect(JSON.stringify(refusal)).not.toMatch(SECRETS)
            expect(await store.getOpenRevision(projectId)).toBeUndefined()
        })

        it('reads channels written as an object, and repeats no URL that is a key or an id', async () => {
            const owner = person('owner')
            await create(owner)

            const keyed = await write(owner, {
                channels: { [URL_]: { kind: 'google_chat', target: URL_ } }
            })
            const named = await write(owner, { channels: [{ id: URL_, target: URL_ }] })

            for (const [response, path] of [
                [keyed, 'channels[0].target'],
                [named, 'channels[0].target']
            ] as const) {
                const refusal = (await response.json()) as Refusal
                expect([response.status, refusal.errors[0]?.path]).toEqual([422, path])
                expect(JSON.stringify(refusal)).not.toMatch(SECRETS)
            }
        })

        it('is looked for in a document of any shape', async () => {
            const owner = person('owner')
            await create(owner)

            const half = await write(owner, { channels: [null, { target: URL_ }, 'x'] })

            expect([half.status, await codeOf(half)]).toEqual([422, 'config.target_refused'])
            expect((await write(owner, { channels: 'none yet' })).status).toBe(201)
        })

        it('stands where the published configuration has it on that channel, and nowhere else', async () => {
            const owner = person('owner')
            const { revisionId } = await publishedWithOne(owner)
            const renamed = posting([URL_])
            renamed.project.name = 'Renamed'

            const opened = await write(owner, renamed, undefined, 'web', revisionId)

            expect(opened.status).toBe(201)
            const tag = opened.headers.get('etag')
            for (const other of [posting(['spaces/AAAA'], [URL_]), posting([`${URL_}0`])]) {
                const refused = await write(owner, other, tag)
                expect([refused.status, await codeOf(refused)]).toEqual([422, 'config.target_refused'])
            }
        })

        it('stands in the open draft that has it, once the published one no longer does', async () => {
            const owner = person('owner')
            const { revisionId } = await publishedWithOne(owner)
            const opened = await write(owner, posting([URL_]), undefined, 'web', revisionId)

            expect((await write(owner, posting([URL_]), opened.headers.get('etag'))).status).toBe(200)
        })

        it('is restored with an old revision, which publishing then refuses', async () => {
            const owner = person('owner')
            const { revisionId } = await publishedWithOne(owner)
            const second = await published(owner, documentOf(), revisionId)

            const restored = await call(owner, 'POST', `/web/config/revisions/${revisionId}/restore-draft`, {
                baseRevisionId: second
            })

            expect(restored.status).toBe(201)
            // The draft has it now, so it can be saved again, and mended.
            const tag = await tagOf(owner)
            expect((await write(owner, posting([URL_]), tag)).status).toBe(200)
            const refused = await publish(owner, await tagOf(owner))
            expect(refused.status).toBe(422)
            const refusal = (await refused.json()) as Refusal
            expect(refusal).toMatchObject({ code: 'config.invalid' })
            expect(refusal.errors).toMatchObject([{ code: 'CFG-611', path: 'channels[c0].target' }])
            expect(JSON.stringify(refusal)).not.toMatch(SECRETS)
            expect((await write(owner, posting(['spaces/AAAA']), await tagOf(owner))).status).toBe(200)
        })

        it('is an error to a check of the configuration, and a wrong shape a warning', async () => {
            const owner = person('owner')
            await project(owner)
            const check = async (document: unknown) =>
                (await call(owner, 'POST', '/web/config/validate', { document })).json()

            const url = await check(posting([URL_]))
            expect(url).toMatchObject({ valid: false, errors: [{ code: 'CFG-611', severity: 'error' }] })
            expect(JSON.stringify(url)).not.toMatch(SECRETS)

            const shape = (await check(posting(['abc', 'webhook']))) as {
                valid: boolean
                warnings: Array<{ code: string }>
            }
            expect(shape.valid).toBe(true)
            expect(shape.warnings.map(({ code }) => code)).toContain('CFG-721')
        })

        it('publishes with a wrong shape that is no URL, once its warning is acknowledged', async () => {
            const owner = person('owner')
            const projectId = await project(owner)
            await write(owner, documentOf())
            const draft = (await store.getOpenRevision(projectId)) as RevisionRow
            await store.saveDraft({
                id: draft.id,
                document: posting(['abc', 'webhook']),
                schemaVersion: SCHEMA_VERSION,
                expectedVersion: draft.draftVersion,
                editorId: owner.id,
                now
            })

            expect((await publish(owner, await tagOf(owner))).status).toBe(200)
        })
    })
})
