// SPDX-License-Identifier: Apache-2.0
// Creating a release in Grant (.plan/02 US-037): the real SQLite store and announce use case, with Better Auth
// replaced by a fake whose session is whatever the session cookie names.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApiTokens, type ProjectRole } from '@grantgate/auth'
import {
    diffConfig,
    documentHash,
    parseConfig,
    projectConfig,
    SCHEMA_VERSION,
    summarizeChanges
} from '@grantgate/config-model'
import { uuidv7Generator } from '@grantgate/core'
import { openSqlite, type Store } from '@grantgate/db'
import { untold } from '@grantgate/words/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ErrorLog } from './app-error.ts'
import { type AuditEvent, createAuditRecorder } from './audit-record.ts'
import { fakeAuth, heldBack, type Person, seatMember } from './auth.fixtures.ts'
import { createDescribedApp as createApp } from './openapi.fixtures.ts'
import { asIfSent } from './rate-limit.fixtures.ts'
import type { ReleaseEvent } from './releases.ts'

vi.mock('./rate-limit.ts', async (original) =>
    (await import('./rate-limit.fixtures.ts')).watchedRateLimit(original)
)

const BASE = 'https://grant.test'
let now = new Date('2026-12-09T10:00:00Z')
const clock = { now: () => now }
const ids = uuidv7Generator(clock)
const SHA = 'a'.repeat(40)
const OTHER_SHA = 'b'.repeat(40)

const document = {
    schemaVersion: SCHEMA_VERSION,
    project: { slug: 'web', name: 'web' },
    environments: [{ id: 'production', name: 'Production' }],
    releaseTypes: [
        {
            id: 'web',
            name: 'Web',
            detection: { sources: [{ kind: 'api' }, { kind: 'manual' }] },
            matching: { tagPattern: { value: 'v*' } },
            fields: [
                { key: 'image', label: 'Image', type: 'text' },
                { key: 'artifact', label: 'Artifact', type: 'url', from: 'artifact.url' }
            ]
        },
        {
            id: 'mobile',
            name: 'Mobile',
            detection: { sources: [{ kind: 'api' }, { kind: 'manual' }] },
            matching: { tagPattern: { value: 'm-*' } },
            fields: [
                { key: 'notes', label: 'Notes', type: 'text', required: true },
                { key: 'channel', label: 'Channel', type: 'text' }
            ],
            lifecycle: { readyOn: 'fields_complete' }
        },
        {
            id: 'hotfix',
            name: 'Hotfix',
            detection: { sources: [{ kind: 'manual' }] },
            matching: { tagPattern: { value: 'hot-*' } },
            fields: [{ key: 'ticket', label: 'Ticket', type: 'text', required: true }]
        },
        {
            id: 'nightly',
            name: 'Nightly',
            detection: { sources: [{ kind: 'api' }] },
            matching: { tagPattern: { value: 'n-*' } }
        }
    ]
}

async function publish(store: Store, orgId: string, projectId: string) {
    const { config, issues } = parseConfig(document)

    if (!config) throw new Error(JSON.stringify(issues))

    const opened = await store.openDraft({
        id: ids.next(),
        orgId,
        projectId,
        document: config,
        baseRevisionId: null,
        schemaVersion: SCHEMA_VERSION,
        authorId: 'alice',
        now
    })

    if (!opened.created) throw new Error('expected a new draft')

    const result = await store.publish({
        id: opened.draft.id,
        expectedStatus: 'draft',
        expectedVersion: opened.draft.draftVersion,
        document: config,
        documentHash: await documentHash(config),
        schemaVersion: SCHEMA_VERSION,
        changeSummary: summarizeChanges(diffConfig({}, config), undefined, config),
        projections: projectConfig(config),
        project: { slug: 'web', name: 'web', icon: null, color: null, description: null },
        publishedBy: 'alice',
        now
    })

    if (!result.published) throw new Error(`publish failed: ${result.reason}`)
}

describe('POST /api/v1/projects/{project}/releases, signed in', () => {
    let dir: string
    let store: Store
    let app: ReturnType<typeof createApp>
    let people: Map<string, Person>
    let roles: Map<string, ProjectRole[]>
    const org = ids.next()
    const project = ids.next()
    const tokens = createApiTokens()

    const person = (role: string, ...inProject: ProjectRole[]) => {
        const id = ids.next()

        people.set(id, { id, active: org, roles: { [org]: role } })
        roles.set(id, inProject)
        return { id, headers: { cookie: `__Host-grant_session=${id}`, origin: BASE } }
    }

    type Who = { id: string; headers: Record<string, string> }
    let deployer: Who

    function build(releases: Store = store, log?: ErrorLog, onReleaseEvent?: (event: ReleaseEvent) => void) {
        return createApp({
            version: '0.0.0-test',
            baseUrl: BASE,
            log,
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
                projects: {
                    store: new Proxy(store, {
                        get: (target, key) =>
                            key === 'projectRolesOf'
                                ? async (_scope: unknown, _project: string, user: string) =>
                                      roles.get(user) ?? []
                                : target[key as keyof Store]
                    }),
                    clock,
                    ids
                },
                tokens: {
                    ports: { apiTokens: store, tokens, clock, ids },
                    projects: store,
                    releases: { releases, clock, ids },
                    ...(onReleaseEvent && { onReleaseEvent })
                }
            }
        })
    }

    beforeEach(async () => {
        now = new Date('2026-12-09T10:00:00Z')
        dir = mkdtempSync(join(tmpdir(), 'grant-by-hand-'))
        store = openSqlite(join(dir, 'grant.db'))
        people = new Map()
        roles = new Map()
        seatMember(store, { id: ids.next(), userId: ids.next(), organizationId: org, role: 'owner' })
        await store.createProject({ id: project, orgId: org, slug: 'web', name: 'web', now })
        await publish(store, org, project)
        app = build()
        deployer = person('member', 'deployer')
    })

    afterEach(async () => {
        await store.close()
        rmSync(dir, { recursive: true, force: true })
    })

    /** A string or a stream is sent as it is, anything else as JSON. */
    const post = (headers: Record<string, string>, body: unknown, ref = 'web') => {
        const stream = body instanceof ReadableStream

        return app.request(`${BASE}/api/v1/projects/${ref}/releases`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...headers },
            body: stream || typeof body === 'string' ? body : JSON.stringify(body),
            ...(stream && { duplex: 'half' })
        })
    }

    const create = (body: unknown, who: Who = deployer, ref = 'web') => post(who.headers, body, ref)

    async function announce(body: unknown) {
        const issued = await tokens.issue('ci')

        await store.createApiToken({
            id: ids.next(),
            orgId: org,
            kind: 'ci',
            projectId: project,
            userId: null,
            name: 'ci',
            prefix: issued.prefix,
            last4: issued.last4,
            scopes: ['release.create'],
            source: 'manual',
            expiresAt: new Date(now.getTime() + 86_400_000),
            createdBy: null,
            createdAt: now,
            hash: issued.hash
        })

        return post({ authorization: `Bearer ${issued.token}` }, body)
    }

    /** The store with one method of its own, to do something at that point of a request. */
    const replacing = <K extends keyof Store>(name: K, method: Store[K]) =>
        new Proxy(store, { get: (target, key) => (key === name ? method : target[key as keyof Store]) })

    /** A store whose first two looks for a release are answered only once both have been made. */
    function bothLook() {
        let looks = 0
        let go = () => {}
        const both = new Promise<void>((resolve) => {
            go = resolve
        })

        return replacing('findRelease', async (...args) => {
            const found = await store.findRelease(...args)

            looks += 1
            if (looks === 2) go()
            if (looks <= 2) await both

            return found
        })
    }

    const releaseOf = async (type: string, tag: string) =>
        store.findRelease({ orgId: org }, project, type, tag)

    const jobs = async () => (await store.listJobs()).map((job) => job.type).sort()

    it('creates a release under the name of the person, each field by its key', async () => {
        const response = await create({
            tag: 'v1.0.0',
            commit: SHA,
            fields: { image: 'registry.test/web:1.0.0', artifact: 'https://acme.test/web.zip', tag: 'x' }
        })

        expect(response.status).toBe(201)
        expect(await response.json()).toMatchObject({
            outcome: 'created',
            release: {
                type: 'web',
                tag: 'v1.0.0',
                commitSha: SHA,
                status: 'ready',
                fields: { image: 'registry.test/web:1.0.0', artifact: 'https://acme.test/web.zip' }
            },
            warnings: [
                {
                    field: 'tag',
                    message: 'tag is not a field of this release type and was ignored',
                    words: { id: 'release.field_unknown', params: { field: 'tag' } }
                }
            ]
        })
        expect(await releaseOf('web', 'v1.0.0')).toMatchObject({
            source: 'manual',
            announcedBy: `user:${deployer.id}`
        })
        expect(await jobs()).toEqual(['notify.card'])
    })

    // The dashboard's form is built from these three reads: the role that creates must be enough for them.
    it('lets someone with only the deployer role read what a release is created from', async () => {
        const read = (path: string) =>
            app.request(`${BASE}/api/v1/projects${path}`, { headers: deployer.headers })
        const [list, mine, published] = [await read(''), await read('/web/me'), await read('/web/config')]

        expect([list.status, mine.status, published.status]).toEqual([200, 200, 200])
        expect(await mine.json()).toMatchObject({ permissions: expect.arrayContaining(['release.create']) })
        expect(await published.json()).toMatchObject({ document: { releaseTypes: expect.any(Array) } })
    })

    it.each(['owner', 'admin'])('lets an organization %s create one', async (role) => {
        expect((await create({ tag: 'v1.0.0' }, person(role))).status).toBe(201)
    })

    it('records a release created by hand', async () => {
        const recorded: Promise<void>[] = []
        const recorder = createAuditRecorder({
            audit: store,
            clock,
            ids,
            log: { error: () => {} }
        })
        const told = (event: ReleaseEvent) => void recorded.push(recorder.record(event as AuditEvent))
        app = build(store, undefined, told)

        expect((await create({ tag: 'v1.0.0' })).status).toBe(201)
        await Promise.all(recorded)
        expect(await store.listAuditEvents({ orgId: org, limit: 10 })).toMatchObject([
            {
                action: 'release.announced',
                actorType: 'user',
                actorId: deployer.id,
                subjectType: 'release',
                projectId: project,
                payload: { tag: 'v1.0.0', source: 'manual' }
            }
        ])
    })

    it('answers the same send again with the release as it is, and writes nothing', async () => {
        const body = { tag: 'v1.0.0', commit: SHA, fields: { image: 'web:1' } }
        const first = (await (await create(body)).json()) as { release: { id: string } }
        const queued = await jobs()
        const again = await create(body)

        expect(again.status).toBe(200)
        expect(await again.json()).toMatchObject({ outcome: 'unchanged', release: { id: first.release.id } })
        expect(await jobs()).toEqual(queued)
    })

    it.each([
        ['another commit', { commit: OTHER_SHA }],
        ['another field value', { fields: { image: 'web:2' } }],
        ['a link added', { url: 'https://acme.test/releases/1' }]
    ])('never changes a release that is there: %s', async (_what, change) => {
        const body = { tag: 'v1.0.0', commit: SHA, fields: { image: 'web:1' } }

        await create(body)
        const before = await releaseOf('web', 'v1.0.0')
        const response = await create({ ...body, ...change })

        expect(response.status).toBe(409)
        expect(await response.json()).toMatchObject({
            code: 'release.exists',
            detail: 'v1.0.0 is already a Web release, and it is ready.',
            hint: 'A release is created once. Tag a new version for another build.',
            details: { releaseId: before?.id, status: 'ready', source: 'manual' }
        })
        expect(await releaseOf('web', 'v1.0.0')).toEqual(before)
    })

    it.each(['building', 'failed'])(
        'leaves a release that CI reports as %s to CI, and says so',
        async (status) => {
            await announce({ tag: 'v1.0.0', commit: SHA, status })
            const response = await create({ tag: 'v1.0.0', commit: SHA })

            expect(response.status).toBe(409)
            expect(await response.json()).toMatchObject({
                code: 'release.exists',
                detail: `v1.0.0 is already a Web release, and it is ${status}.`,
                hint: 'CI announced it, so CI decides what becomes of it. Tag a new version for another build.'
            })
            expect(await releaseOf('web', 'v1.0.0')).toMatchObject({ status, source: 'api' })
        }
    )

    it('answers a release that CI made ready, sent again by hand, as unchanged', async () => {
        await announce({ tag: 'v1.0.0', commit: SHA })
        const response = await create({ tag: 'v1.0.0', commit: SHA })

        expect(await response.json()).toMatchObject({ outcome: 'unchanged' })
        expect(await releaseOf('web', 'v1.0.0')).toMatchObject({ source: 'api' })
    })

    it('fills in what a release still building lacks, and nothing after that', async () => {
        const first = await create({ tag: 'm-1.0.0' })

        expect(first.status).toBe(201)
        expect(await first.json()).toMatchObject({
            release: { status: 'building' },
            warnings: [
                {
                    field: 'notes',
                    message:
                        'notes is required before the release can be ready: it stays building until you create it again with it',
                    words: { id: 'release.field_waits', params: { field: 'notes', by: 'hand' } }
                }
            ]
        })

        const filled = await create({ tag: 'm-1.0.0', fields: { notes: 'Store build 7' } })

        expect(filled.status).toBe(200)
        expect(await filled.json()).toMatchObject({
            outcome: 'status_changed',
            release: { status: 'ready', fields: { notes: 'Store build 7' } }
        })
        expect((await create({ tag: 'm-1.0.0', fields: { notes: 'Store build 8' } })).status).toBe(409)
    })

    it('answers the send that completed a release, sent again, as unchanged', async () => {
        await create({ tag: 'm-1.0.0', commit: SHA })
        const completing = { tag: 'm-1.0.0', fields: { notes: 'Store build 7' } }
        await create(completing)
        const queued = await jobs()
        const again = await create(completing)

        expect(again.status).toBe(200)
        expect(await again.json()).toMatchObject({ outcome: 'unchanged', release: { status: 'ready' } })
        expect(await jobs()).toEqual(queued)
    })

    it.each([
        ['the tag alone', {}],
        ['no commit', { fields: { image: 'web:1' } }],
        ['no field', { commit: SHA }]
    ])('takes what a second send leaves out as agreeing: %s', async (_what, body) => {
        await create({ tag: 'v1.0.0', commit: SHA, fields: { image: 'web:1' } })
        const before = await releaseOf('web', 'v1.0.0')
        const response = await create({ tag: 'v1.0.0', ...body })

        expect(await response.json()).toMatchObject({ outcome: 'unchanged' })
        expect(await releaseOf('web', 'v1.0.0')).toEqual(before)
    })

    it.each<[string, { commit?: string; ref?: string; url?: string; fields?: Record<string, string> }]>([
        ['a field', { fields: { channel: 'beta' } }],
        ['the commit', { commit: OTHER_SHA }],
        ['the ref', { ref: 'refs/heads/other' }],
        ['the link', { url: 'https://acme.test/releases/2' }]
    ])('never lets another person replace %s of a release still building', async (_what, change) => {
        await create({
            tag: 'm-1.0.0',
            commit: SHA,
            ref: 'refs/heads/main',
            url: 'https://acme.test/releases/1',
            fields: { channel: 'stable' }
        })
        const before = await releaseOf('mobile', 'm-1.0.0')
        const response = await create(
            { tag: 'm-1.0.0', ...change, fields: { notes: 'Theirs', ...change.fields } },
            person('member', 'deployer')
        )

        expect(response.status).toBe(409)
        expect(await response.json()).toMatchObject({ code: 'release.exists' })
        expect(await releaseOf('mobile', 'm-1.0.0')).toEqual(before)
    })

    it.each([
        ['the same values', 'web:1', 200],
        ['other values', 'web:2', 409]
    ])('makes one release and one card of two sends at once, with %s', async (_what, image, second) => {
        app = build(bothLook())
        const answers = await Promise.all([
            create({ tag: 'v1.0.0', fields: { image: 'web:1' } }),
            create({ tag: 'v1.0.0', fields: { image } }, person('member', 'deployer'))
        ])

        expect(answers.map(({ status }) => status).sort()).toEqual([201, second].sort())
        expect(await store.listReleases({ orgId: org }, { projectId: project, limit: 9 })).toHaveLength(1)
        expect(await jobs()).toEqual(['notify.card'])
    })

    it.each([
        ['the same values', 'Store build 7', 200],
        ['other values', 'Store build 8', 409]
    ])('finishes a building release once for two sends at once, with %s', async (_what, notes, second) => {
        await create({ tag: 'm-1.0.0' })
        app = build(bothLook())
        const answers = await Promise.all([
            create({ tag: 'm-1.0.0', fields: { notes: 'Store build 7' } }),
            create({ tag: 'm-1.0.0', fields: { notes } }, person('member', 'deployer'))
        ])

        expect(answers.map(({ status }) => status).sort()).toEqual([200, second].sort())
        expect(await jobs()).toEqual(['notify.card'])
    })

    it.each<[string, Record<string, string>]>([
        ['nothing new', {}],
        ['a value of its own', { notes: 'Theirs' }]
    ])('writes nothing over what CI announced between its read and its write: %s', async (_what, fields) => {
        await create({ tag: 'm-1.0.0' })
        let told = false
        app = build(
            replacing('updateRelease', async (...args) => {
                if (!told) {
                    told = true
                    const theirs = { tag: 'm-1.0.0', type: 'mobile', status: 'building', fields }

                    expect((await announce(theirs)).status).toBe(200)
                }

                return store.updateRelease(...args)
            })
        )

        const response = await create({ tag: 'm-1.0.0', fields: { notes: 'Mine' } })

        expect(response.status).toBe(409)
        expect(await releaseOf('mobile', 'm-1.0.0')).toMatchObject({
            status: 'building',
            source: 'api',
            fields
        })
    })

    it.each([
        ['a link that is not https', { url: 'http://acme.test' }, 'release.invalid_url'],
        ['too long a link', { url: `https://acme.test/${'x'.repeat(2000)}` }, 'validation.failed'],
        ['too long a ref', { ref: 'r'.repeat(256) }, 'release.invalid_ref'],
        ['a commit that is no SHA', { commit: 'main' }, 'release.invalid_commit']
    ])('refuses %s, as an announcement does', async (_what, body, code) => {
        const response = await create({ tag: 'v1.0.0', ...body })

        expect(response.status).toBe(422)
        expect(await response.json()).toMatchObject({ code })
    })

    it('holds no email in what it answers, records, queues or logs', async () => {
        const logged: unknown[] = []
        app = build(store, { error: (...line) => logged.push(line) })
        const answers = [
            await create({ tag: 'v1.0.0' }),
            await create({ tag: 'v1.0.0' }),
            await create({ tag: 'v1.0.0', commit: SHA }),
            await create({ tag: 'hot-1.0.0' }),
            await create({ tag: 'v2.0.0' }, person('member'))
        ]
        const release = await releaseOf('web', 'v1.0.0')
        const events = await store.listReleaseEvents({ orgId: org }, release?.id as string)

        expect(events.map(({ actor }) => actor)).toEqual([`user:${deployer.id}`])
        const said = await Promise.all(answers.map((answer) => answer.text()))
        expect(JSON.stringify([said, release, events, await store.listJobs(), logged])).not.toContain(
            'acme.test'
        )
    })

    it('says which fields to fill in', async () => {
        const response = await create({ tag: 'hot-1.0.0' })

        expect(response.status).toBe(422)
        expect(await response.json()).toMatchObject({
            code: 'release.missing_fields',
            title: 'Release not created',
            hint: 'Fill in ticket, then create the release again.',
            words: {
                title: [{ id: 'release.not_created' }],
                message: [{ id: 'release.missing_fields', params: { fields: ['ticket'] } }],
                hint: [{ id: 'release.missing_fields_fill', params: { fields: ['ticket'] } }]
            }
        })
    })

    it('says to fix a value of the wrong shape', async () => {
        const response = await create({ tag: 'v1.0.0', fields: { artifact: 'ftp://acme.test' } })

        expect(response.status).toBe(422)
        expect(await response.json()).toMatchObject({
            code: 'release.invalid_fields',
            hint: 'Fix the field values and create the release again.',
            words: {
                message: [{ id: 'release.field_invalid.url', params: { label: expect.any(String) } }],
                hint: [{ id: 'release.invalid_fields_fix', params: { by: 'hand' } }]
            },
            details: { issues: [{ words: { id: 'release.field_invalid.url' } }] }
        })
    })

    it('takes only a type that takes releases made by hand', async () => {
        const response = await create({ tag: 'n-1.0.0', type: 'nightly' })

        expect(response.status).toBe(422)
        expect(await response.json()).toMatchObject({ code: 'release.source_not_accepted' })
        expect(await releaseOf('nightly', 'n-1.0.0')).toBeUndefined()
    })

    it.each([
        ['a status, which is CI’s to say', { tag: 'v1.0.0', status: 'failed' }],
        ['authors', { tag: 'v1.0.0', authors: [] }],
        ['no tag', {}],
        ['text that is no JSON', 'tag=v1.0.0']
    ])('refuses %s', async (_what, body) => {
        const response = await post(deployer.headers, body)

        expect(response.status).toBe(422)
        expect(await response.json()).toMatchObject({
            code: 'validation.failed',
            words: { id: 'validation.failed.release' }
        })
        expect(await releaseOf('web', 'v1.0.0')).toBeUndefined()
    })

    it('names which of the two texts a person can paste is too long, and how long it may be', async () => {
        const url = `https://ci.example.com/${'a'.repeat(2000)}`
        const response = await create({ tag: 'v1.0.0', commit: 'a'.repeat(101), url })

        expect(response.status).toBe(422)
        expect(((await response.json()) as { errors: unknown[] }).errors).toEqual([
            {
                pointer: '/commit',
                code: 'too_big',
                message: 'Too big: expected string to have <=100 characters',
                words: { id: 'release.body_too_long', params: { max: 100 } }
            },
            {
                pointer: '/url',
                code: 'too_big',
                message: 'Too big: expected string to have <=2000 characters',
                words: { id: 'release.body_too_long', params: { max: 2000 } }
            }
        ])
        expect(await releaseOf('web', 'v1.0.0')).toBeUndefined()
    })

    it('refuses a body larger than an announcement may be', async () => {
        const response = await create({ tag: 'v1.0.0', fields: { image: 'x'.repeat(600_000) } })

        expect(response.status).toBe(413)
        const body = (await response.json()) as Record<string, string>
        expect(body).toMatchObject({
            code: 'request.too_large',
            words: { id: 'request.too_large.release' }
        })
        expect(untold(body)).toEqual([])
    })

    /** A body that says whether the route has asked for it. */
    function unread() {
        const sent = { read: false, body: null as unknown as ReadableStream<Uint8Array> }
        sent.body = heldBack({ tag: 'v1.0.0' }, () => {
            sent.read = true
        })

        return sent
    }

    it('refuses someone who may not create releases, before reading what they send', async () => {
        for (const who of [person('member'), person('member', 'approver')]) {
            const sent = unread()
            const response = await post(who.headers, sent.body)

            expect(response.status).toBe(403)
            const body = (await response.json()) as Record<string, string>
            expect(body).toMatchObject({
                code: 'auth.forbidden',
                words: { id: 'auth.forbidden.create_release', params: { project: 'web' } }
            })
            expect(untold(body)).toEqual([])
            expect(sent.read).toBe(false)
        }
    })

    it('does not find a project of another organization, before asking for rights or reading', async () => {
        const theirs = ids.next()
        await store.createProject({ id: theirs, orgId: ids.next(), slug: 'theirs', name: 'theirs', now })

        for (const ref of ['theirs', theirs, 'nothing']) {
            const sent = unread()
            const response = await post(person('member').headers, sent.body, ref)

            expect(response.status).toBe(404)
            expect(await response.json()).toMatchObject({
                code: 'not_found',
                words: { id: 'not_found.config_project', params: { ref } }
            })
            expect(sent.read).toBe(false)
        }
    })

    it('refuses a session that signs nobody in', async () => {
        const response = await post({ cookie: '__Host-grant_session=gone', origin: BASE }, { tag: 'v1' })

        expect(response.status).toBe(401)
    })

    it('answers a caller with neither a session nor a token as the announce does', async () => {
        const response = await post({}, { tag: 'v1.0.0' })

        expect(response.status).toBe(401)
        expect(response.headers.get('www-authenticate')).toBe('Bearer')
        expect(await response.json()).toMatchObject({
            code: 'auth.unauthenticated',
            title: 'API token required'
        })
    })

    it.each([
        ['another origin', 'https://elsewhere.test'],
        ['no origin', undefined]
    ])('refuses a request from %s', async (_what, origin) => {
        const response = await post(
            { cookie: deployer.headers.cookie as string, ...(origin && { origin }) },
            { tag: 'v1.0.0' }
        )

        expect(response.status).toBe(403)
        expect(await response.json()).toMatchObject({ title: 'Cross-site request refused' })
        expect(await releaseOf('web', 'v1.0.0')).toBeUndefined()
    })

    it.each(['Bearer junk', 'bearer grant_ci_0000', 'Bearer two words', 'Bearer'])(
        'never takes the session in place of a token sent with it: %s',
        async (authorization) => {
            const response = await post({ ...deployer.headers, authorization }, { tag: 'v1.0.0' })

            expect(response.status).toBe(400)
            expect(await response.json()).toMatchObject({ code: 'auth.ambiguous' })
            expect(await releaseOf('web', 'v1.0.0')).toBeUndefined()
        }
    )

    it('takes the session behind a proxy with a password of its own', async () => {
        const headers = { ...deployer.headers, authorization: 'Basic dXNlcjpwYXNz' }

        expect((await post(headers, { tag: 'v1.0.0' })).status).toBe(201)
    })

    it('refuses an archived project, one archived while the body arrived too', async () => {
        const slow = heldBack({ tag: 'v1.0.0' }, () => {
            void store.setProjectArchived(org, project, true, now)
        })
        const response = await post(deployer.headers, slow)

        expect(response.status).toBe(409)
        expect(await response.json()).toMatchObject({
            code: 'project.archived',
            hint: 'Restore it with PATCH /api/v1/projects/web and {"archived": false}, then create the release again.',
            words: { id: 'project.archived.releases', params: { slug: 'web', next: 'create' } }
        })
        expect(await releaseOf('web', 'v1.0.0')).toBeUndefined()
    })

    it('refuses a project with nothing published', async () => {
        await store.createProject({ id: ids.next(), orgId: org, slug: 'new', name: 'new', now })
        const response = await create({ tag: 'v1.0.0' }, deployer, 'new')

        expect(response.status).toBe(409)
        expect(await response.json()).toMatchObject({
            code: 'project.not_published',
            words: { id: 'project.not_published.releases', params: { slug: 'new', next: 'create' } }
        })
    })

    it('limits what one person sends in a minute, and no one else by it', async () => {
        const empty = () => post(deployer.headers, {})
        await asIfSent(119, empty)
        expect((await empty()).status).toBe(422)

        const response = await create({ tag: 'v1.0.0' })

        expect(response.status).toBe(429)
        expect(response.headers.get('retry-after')).toBe('60')
        const body = (await response.json()) as Record<string, string>
        expect(body).toMatchObject({ words: { id: 'rate_limited.releases.minute', params: { max: 120 } } })
        expect(untold(body)).toEqual([])
        expect((await create({ tag: 'v1.0.0' }, person('owner'))).status).toBe(201)
    })
})
