// SPDX-License-Identifier: Apache-2.0
// The older release route's settings over HTTP: who may see and change them, the checks on what is saved,
// and a secret that only goes in.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSqlite, type Store } from '@grantgate/db'
import { untold } from '@grantgate/words/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fakeAuth, heldBack, type Person } from './auth.fixtures.ts'
import { publishConfig } from './legacy-release.fixtures.ts'
import type { LegacyReleaseEvent } from './legacy-release-settings-routes.ts'
import { createDescribedApp } from './openapi.fixtures.ts'
import { createSecretVault } from './secret-vault.ts'

const BASE = 'https://grant.test'
const SECRET = 'correct-horse-battery-staple-correct-horse'
const vault = createSecretVault([Buffer.alloc(32, 7).toString('base64')])

let next = 2000
const ids = { next: () => `00000000-0000-7000-8000-${String(++next).padStart(12, '0')}` }

let now: Date
const clock = { now: () => now }
let dir: string
let store: Store
let people: Map<string, Person>
let events: LegacyReleaseEvent[]
let lines: unknown[]
let project: string
const org = ids.next()
const otherOrg = ids.next()

beforeEach(async () => {
    now = new Date('2026-12-25T10:00:00Z')
    dir = mkdtempSync(join(tmpdir(), 'grant-legacy-settings-'))
    store = openSqlite(join(dir, 'grant.db'))
    people = new Map()
    events = []
    lines = []
    project = ids.next()

    await store.createProject({ id: project, orgId: org, slug: 'web', name: 'Web', now })
    await store.createProject({ id: ids.next(), orgId: org, slug: 'draft', name: 'Draft', now })
    await store.createProject({ id: ids.next(), orgId: otherOrg, slug: 'theirs', name: 'Theirs', now })
    await publishConfig({ store, ids, now, orgId: org, projectId: project })
})

afterEach(async () => {
    await store.close()
    rmSync(dir, { recursive: true, force: true })
})

function app(
    { organization }: { organization?: string } = { organization: 'acme' },
    stored: Partial<Store> = {}
) {
    const write = (fields: object, message: string) => {
        lines.push({ message, ...fields })
    }

    return createDescribedApp({
        version: 'test',
        baseUrl: BASE,
        log: { error: write },
        identity: {
            auth: fakeAuth(people, () => now),
            providers: [],
            passkey: false,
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
            legacyRelease: {
                organization,
                store: {
                    ...store,
                    findOrganizationBySlug: async (slug) => (slug === 'acme' ? org : undefined),
                    ...stored
                },
                vault,
                releases: { releases: store, clock, ids },
                log: { info: write, warn: write, error: write },
                onEvent: (event) => events.push(event)
            }
        }
    })
}

function person(role: string, organization = org, signedInAt?: Date) {
    const id = ids.next()

    people.set(id, { id, active: organization, roles: { [organization]: role }, signedInAt })
    return { cookie: `__Host-grant_session=${id}`, origin: BASE }
}

type Said = Parameters<typeof untold>[0] & { words?: { id: string } }

/** The id of what a refusal says, and of each thing it lists; nothing is told that the English does not. */
function named(body: Said & { errors?: Said[] }) {
    expect([body, ...(body.errors ?? []).filter(({ words }) => words)].flatMap(untold)).toEqual([])

    return [body.words?.id, ...(body.errors ?? []).map(({ words }) => words?.id)]
}

async function call(
    headers: Record<string, string>,
    method: string,
    path = '',
    body?: unknown,
    server = app()
) {
    const response = await server.request(`${BASE}/api/v1/legacy-release${path}`, {
        method,
        headers: { ...headers, 'content-type': 'application/json' },
        ...(body !== undefined && { body: typeof body === 'string' ? body : JSON.stringify(body) })
    })
    const text = await response.text()

    return {
        status: response.status,
        etag: response.headers.get('etag'),
        text,
        body: text ? JSON.parse(text) : undefined
    }
}

const mapping = { 'acme/web': { project: 'web', artifactField: { web: 'image', mobile: 'runtime' } } }
/** A save over what is there now, as the page sends one. */
const save = async (headers: Record<string, string>, repositories: unknown, server = app()) => {
    const { etag } = await call(headers, 'GET', '', undefined, server)

    return saveOver(etag, headers, repositories, server)
}
const saveOver = (
    etag: string | null,
    headers: Record<string, string>,
    repositories: unknown,
    server = app()
) => call({ ...headers, 'if-match': etag as string }, 'PUT', '', { repositories }, server)
const setSecret = (headers: Record<string, string>, value: unknown, server = app()) =>
    call(headers, 'PUT', '/secret', { value }, server)

/** What the public route answers to a pipeline that sends `secret`. */
const announce = async (secret: string) =>
    (
        await app().request('/internal/release', {
            method: 'POST',
            body: JSON.stringify({
                secret,
                kind: 'release-ready',
                repository: 'acme/web',
                release_tag: 'v1.0.0',
                status: 'success',
                artifact: 'acme/web:1.0.0'
            })
        })
    ).text()

describe('who may use the older release route’s settings', () => {
    const requests = [
        ['GET', '', undefined],
        ['PUT', '', { repositories: {} }],
        ['PUT', '/secret', { value: SECRET }]
    ] as const

    it.each(requests)(
        '%s %s: an owner of the organization the variable names',
        async (method, path, body) => {
            for (const role of ['owner', 'admin,owner']) {
                const owner = person(role)
                const { etag } = await call(owner, 'GET')
                const headers = { ...owner, 'if-match': etag as string }

                expect((await call(headers, method, path, body)).status).toBe(200)
            }
        }
    )

    it.each(requests)('%s %s: nobody else', async (method, path, body) => {
        expect((await call({ origin: BASE }, method, path, body)).status).toBe(401)

        for (const role of ['admin', 'member', 'ownerx']) {
            const refused = await call(person(role), method, path, body)

            expect([refused.status, refused.body.code]).toEqual([403, 'auth.forbidden'])
            expect(named(refused.body)).toEqual(['auth.forbidden.older_release'])
        }

        for (const [headers, server] of [
            [person('owner', otherOrg), app()],
            [person('owner'), app({})],
            [person('owner'), app({ organization: 'globex' })]
        ] as const) {
            const gone = await call(headers, method, path, body, server)
            expect([gone.status, named(gone.body)]).toEqual([404, ['not_found.older_release']])
        }

        await expect(store.getLegacyShimSetting({ orgId: org })).resolves.toBeUndefined()
        await expect(store.readOrgSecret({ orgId: org }, 'LEGACY_SHARED_SECRET')).resolves.toBeUndefined()
    })

    it('refuses a change asked for by another site', async () => {
        const owner = person('owner')

        expect((await save({ ...owner, origin: 'https://evil.test' }, mapping)).status).toBe(403)
        expect((await setSecret({ cookie: owner.cookie }, SECRET)).status).toBe(403)
    })
})

describe('saving the mapping', () => {
    it('saves it and reads it back, and the route then uses it', async () => {
        const owner = person('owner')

        await expect(call(owner, 'GET')).resolves.toMatchObject({
            body: { repositories: {}, secret: null, readable: true }
        })
        expect((await save(owner, mapping)).status).toBe(200)
        expect((await setSecret(owner, SECRET)).status).toBe(200)

        await expect(call(owner, 'GET')).resolves.toMatchObject({ body: { repositories: mapping } })
        await expect(store.getLegacyShimSetting({ orgId: org })).resolves.toEqual({
            secretName: 'LEGACY_SHARED_SECRET',
            repositories: mapping
        })
        await expect(announce(SECRET)).resolves.toBe('{"ok":true,"posted":"card"}')
        expect(events[0]).toEqual({
            type: 'legacy_shim.settings_saved',
            orgId: org,
            actor: expect.stringMatching(/^user:/),
            repositories: [{ repository: 'acme/web', before: null, after: mapping['acme/web'] }],
            ip: null,
            userAgent: null
        })
    })

    it.each([
        ['a project the organization has not', { project: 'gone' }, 'project', 'project_not_found'],
        ['another organization’s project', { project: 'theirs' }, 'project', 'project_not_found'],
        ['a project that is not published', { project: 'draft' }, 'project', 'not_published'],
        [
            'a release type the project has not',
            { project: 'web', artifactField: { desktop: 'image' } },
            'artifactField/desktop',
            'unknown_type'
        ],
        [
            'a field the type has not',
            { project: 'web', artifactField: { web: 'digest' } },
            'artifactField/web',
            'unknown_field'
        ],
        [
            'a field that cannot hold the artifact',
            { project: 'web', artifactField: { web: 'build' } },
            'artifactField/web',
            'field_type'
        ]
    ])('refuses %s, and saves nothing', async (_name, entry, at, code) => {
        const refused = await save(person('owner'), {
            'acme/web': { artifactField: {}, ...entry }
        })

        expect([refused.status, refused.body.code]).toEqual([422, 'validation.failed'])
        expect(refused.body.errors).toEqual([
            {
                pointer: `/repositories/acme~1web/${at}`,
                code,
                message: expect.any(String),
                words: expect.objectContaining({ id: `legacy_shim.${code}` })
            }
        ])
        expect(named(refused.body)).toEqual(['validation.failed.older_release', `legacy_shim.${code}`])
        await expect(store.getLegacyShimSetting({ orgId: org })).resolves.toBeUndefined()
    })

    it('does not count an `api` source that no announcement can come in by', async () => {
        const typeFrom = (id: string, source: object) => ({
            id,
            name: id,
            detection: { sources: [source] },
            matching: { tagPattern: { value: `${id}-*` } },
            fields: [{ key: 'image', label: 'Image', type: 'image_ref' }]
        })
        const publish = async (slug: string, types: object[]) => {
            const projectId = ids.next()
            await store.createProject({ id: projectId, orgId: org, slug, name: slug, now })
            await publishConfig({ store, ids, now, orgId: org, projectId }, { slug, types })
        }
        const narrowed = typeFrom('narrowed', { kind: 'api', source: 'app' })
        await publish('mixed', [typeFrom('plain', { kind: 'api' }), narrowed])
        await publish('none', [narrowed])
        await publish('tags', [typeFrom('plain', { kind: 'api' }), typeFrom('tagged', { kind: 'manual' })])
        const owner = person('owner')

        const type = await save(owner, {
            'acme/web': { project: 'mixed', artifactField: { narrowed: 'image' } }
        })
        const project = await save(owner, { 'acme/web': { project: 'none', artifactField: {} } })

        expect([type.body.errors, project.body.errors]).toEqual([
            [
                expect.objectContaining({
                    code: 'type_without_api',
                    message:
                        'narrowed does not accept releases from the API: its `api` source names `source`, which no announcement does. Remove `source` from that source and publish, or choose no field for it.'
                })
            ],
            [expect.objectContaining({ code: 'no_api_type' })]
        ])
        expect([named(type.body)[1], named(project.body)[1]]).toEqual([
            'legacy_shim.type_without_api.source',
            'legacy_shim.no_api_type'
        ])
        const tags = await save(owner, {
            'acme/web': { project: 'tags', artifactField: { tagged: 'image' } }
        })
        expect(named(tags.body)[1]).toBe('legacy_shim.type_without_api.none')
    })

    it('tells a configuration it cannot read from one never published', async () => {
        const owner = person('owner')
        const never = await save(owner, { 'acme/web': { project: 'draft', artifactField: {} } })
        const newer = app(undefined, {
            getPublished: async (id) => {
                const published = await store.getPublished(id)

                return published && { ...published, document: { schemaVersion: 999 } }
            }
        })
        const unread = await save(owner, mapping, newer)

        expect(never.body.errors[0]).toMatchObject({
            code: 'not_published',
            message: 'Publish project draft first, then map it.'
        })
        expect(named(unread.body)[1]).toBe('legacy_shim.config_unreadable')
        expect(unread.body.errors[0]).toMatchObject({
            code: 'config_unreadable',
            message:
                'This version of Grant cannot read the published configuration of project web. Upgrade Grant, or publish the configuration again.'
        })
    })

    it('logs for each repository what it was mapped to and what it is now', async () => {
        const owner = person('owner')
        await save(owner, { ...mapping, 'acme/old': { project: 'web', artifactField: {} } })
        events = []

        await save(owner, {
            'acme/web': { project: 'web', artifactField: { web: 'link' } },
            'acme/new': { project: 'web', artifactField: {} }
        })

        expect(events).toEqual([
            expect.objectContaining({
                repositories: [
                    {
                        repository: 'acme/web',
                        before: mapping['acme/web'],
                        after: { project: 'web', artifactField: { web: 'link' } }
                    },
                    { repository: 'acme/old', before: { project: 'web', artifactField: {} }, after: null },
                    { repository: 'acme/new', before: null, after: { project: 'web', artifactField: {} } }
                ]
            })
        ])
    })

    it('saves over a row written by hand, with spaces and escapes of its own', async () => {
        const owner = person('owner')
        expect((await save(owner, mapping)).status).toBe(200)
        const written = `{ "secretName": "LEGACY_SHARED_SECRET",
              "repositories": { "acme\\/web": { "project": "web", "artifactField": { } } } }`
        const database = (store.authDatabase.db as any).$client
        database
            .prepare('UPDATE instance_setting SET value = ? WHERE key = ?')
            .run(written, `legacy_shim:${org}`)
        await expect(call(owner, 'GET')).resolves.toMatchObject({
            body: { repositories: { 'acme/web': { project: 'web', artifactField: {} } }, readable: true }
        })

        expect((await save(owner, mapping)).status).toBe(200)
        await expect(call(owner, 'GET')).resolves.toMatchObject({ body: { repositories: mapping } })
    })

    it('says what is wrong with a repository name', async () => {
        const answer = await save(person('owner'), { 'acme/web ': mapping['acme/web'] })

        expect(answer.body.errors).toEqual([
            expect.objectContaining({
                pointer: '/repositories/acme/web ',
                message: 'Has a space or a line break at an end: remove it'
            })
        ])
        expect(named(answer.body)[1]).toBe('validation.older_release.edges')
    })

    // A box of only spaces is trimmed to nothing before the page sends it.
    it('names an empty name, which a page can send', async () => {
        const answer = await save(person('owner'), { '': mapping['acme/web'] })

        expect(answer.body.errors).toEqual([
            expect.objectContaining({
                pointer: '/repositories/',
                message: 'Too small: expected string to have >=1 characters'
            })
        ])
        expect(named(answer.body)[1]).toBe('validation.older_release.empty')
    })

    it('says how long a name may be in words for the page', async () => {
        const name = 'a'.repeat(201)
        const answer = await save(person('owner'), { [name]: mapping['acme/web'] })

        expect(answer.body.errors).toEqual([
            expect.objectContaining({ pointer: `/repositories/${name}`, message: 'At most 200 characters' })
        ])
        expect(named(answer.body)[1]).toBe('validation.older_release.long')
        const many = Object.fromEntries(
            Array.from({ length: 101 }, (_, i) => [`acme/r${i}`, mapping['acme/web']])
        )
        expect(named((await save(person('owner'), many)).body)[1]).toBe(
            'validation.older_release.repositories'
        )
    })

    it('takes a save only over the version that was read', async () => {
        const owner = person('owner')
        const first = await call(owner, 'GET')

        const saved = await saveOver(first.etag, owner, mapping)
        expect([saved.status, saved.etag]).toEqual([200, expect.any(String)])
        expect(saved.etag).not.toBe(first.etag)
        await expect(call(owner, 'GET')).resolves.toMatchObject({ etag: saved.etag })

        // Somebody who read before that save would undo it unseen.
        const late = await saveOver(first.etag, owner, {})
        expect([late.status, late.body.code, late.etag]).toEqual([412, 'legacy_shim.changed', saved.etag])
        expect(named(late.body)).toEqual(['legacy_shim.changed.meanwhile'])
        await expect(store.getLegacyShimSetting({ orgId: org })).resolves.toMatchObject({
            repositories: mapping
        })
        expect((await saveOver(saved.etag, owner, {})).status).toBe(200)
    })

    it.each([
        [undefined, 428],
        ['*', 400],
        ['W/"none"', 400],
        ['none', 400]
    ])('asks for the version read: If-Match %s answers %d', async (tag, status) => {
        const owner = person('owner')
        const headers: Record<string, string> = tag ? { ...owner, 'if-match': tag } : owner

        const refused = await call(headers, 'PUT', '', { repositories: {} })
        expect(refused.status).toBe(status)
        expect(named(refused.body)).toEqual([
            status === 428 ? 'legacy_shim.changed.if_match' : 'validation.failed.older_release_if_match'
        ])
        await expect(store.getLegacyShimSetting({ orgId: org })).resolves.toBeUndefined()
    })

    it.each([
        ['nothing saved', false],
        ['a mapping saved', true]
    ])('refuses a save that another one overtook, with %s before', async (_, before) => {
        const owner = person('owner')
        if (before) await save(owner, mapping)
        const theirs = { secretName: 'LEGACY_SHARED_SECRET', repositories: {} }
        const overtaken = app(undefined, {
            saveLegacyShimSetting: async (scope, setting, at, over) => {
                await store.saveLegacyShimSetting(scope, theirs, at)

                return store.saveLegacyShimSetting(scope, setting, at, over)
            }
        })

        const late = await save(owner, { 'acme/api': mapping['acme/web'] }, overtaken)

        expect([late.status, late.body.code]).toEqual([412, 'legacy_shim.changed'])
        await expect(store.getLegacyShimSetting({ orgId: org })).resolves.toEqual(theirs)
    })

    it('refuses a project by its id: the setting holds slugs', async () => {
        const refused = await save(person('owner'), { 'acme/web': { project, artifactField: {} } })

        expect(refused.body.errors[0].code).toBe('project_not_found')
    })

    it.each([
        [{ '': { project: 'web', artifactField: {} } }],
        [{ ' acme/web': { project: 'web', artifactField: {} } }],
        [{ 'acme/\nweb': { project: 'web', artifactField: {} } }],
        [{ 'acme/web': { project: 'web' } }],
        [{ 'acme/web': { project: 'web', artifactField: {}, secret: 'x' } }],
        [Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`acme/r${i}`, mapping['acme/web']]))],
        [null]
    ])('refuses a mapping that is no mapping: %#', async (repositories) => {
        expect((await save(person('owner'), repositories)).status).toBe(422)
    })

    it('refuses a body over the limit', async () => {
        const long = { repositories: { ['x'.repeat(70_000)]: mapping['acme/web'] } }

        const refused = await call(person('owner'), 'PUT', '', long)
        expect([refused.status, named(refused.body)]).toEqual([413, ['request.too_large.older_release']])
    })

    it('says that a saved setting cannot be read, and lets it be saved again', async () => {
        const owner = person('owner')
        await store.saveLegacyShimSetting({ orgId: org }, { repositories: 5 }, now)
        events = []

        await expect(call(owner, 'GET')).resolves.toMatchObject({
            body: { repositories: {}, readable: false }
        })
        expect((await save(owner, mapping)).status).toBe(200)
        await expect(call(owner, 'GET')).resolves.toMatchObject({ body: { readable: true } })
        expect(events).toEqual([
            expect.objectContaining({
                repositories: [{ repository: 'acme/web', before: 'unreadable', after: mapping['acme/web'] }]
            })
        ])
    })
})

describe('the shared secret', () => {
    it('is sealed, and only its version, fingerprint and time come back', async () => {
        const owner = person('owner')
        const written = await setSecret(owner, SECRET)

        expect(written.body).toEqual({
            secret: { version: 1, fingerprint: expect.any(String), updatedAt: now.toISOString() }
        })
        const row = await store.readOrgSecret({ orgId: org }, 'LEGACY_SHARED_SECRET')
        expect(JSON.stringify(row)).not.toContain(SECRET)

        const read = await call(owner, 'GET')
        expect([written.text, read.text, JSON.stringify(events), JSON.stringify(lines)].join()).not.toContain(
            SECRET
        )
        expect(events).toEqual([
            {
                type: 'legacy_shim.secret_written',
                orgId: org,
                actor: expect.stringMatching(/^user:/),
                version: 1,
                fingerprint: written.body.secret.fingerprint,
                ip: null,
                userAgent: null
            }
        ])
    })

    it('takes a new value as a new version, and the same one as no change', async () => {
        const owner = person('owner')
        await save(owner, mapping)
        await setSecret(owner, SECRET)
        now = new Date(now.getTime() + 1000)

        expect((await setSecret(owner, SECRET)).body.secret.version).toBe(1)
        expect(events.filter(({ type }) => type === 'legacy_shim.secret_written')).toHaveLength(1)

        expect((await setSecret(owner, `${SECRET}-new`)).body.secret).toMatchObject({
            version: 2,
            updatedAt: now.toISOString()
        })
        await expect(announce(SECRET)).resolves.toBe('{"ok":false,"error":"unauthorized"}')
        await expect(announce(`${SECRET}-new`)).resolves.toBe('{"ok":true,"posted":"card"}')
    })

    it('needs a passkey confirmation', async () => {
        const stale = person('owner', org, new Date(now.getTime() - 16 * 60_000))
        const refused = await setSecret(stale, SECRET)

        expect([refused.status, refused.body.code]).toEqual([403, 'auth.step_up_required'])
        expect(named(refused.body)).toEqual(['auth.step_up_required.older_release'])
        await expect(store.readOrgSecret({ orgId: org }, 'LEGACY_SHARED_SECRET')).resolves.toBeUndefined()
        // Reading and saving the mapping do not: no secret passes.
        expect((await call(stale, 'GET')).status).toBe(200)
        expect((await save(stale, mapping)).status).toBe(200)
    })

    it('names the route where the server takes no passkey', async () => {
        const owner = person('owner')
        const signedIn = people.get(owner.cookie.split('=')[1] as string) as Person
        signedIn.passkeyAt = null
        signedIn.lacks = { unavailable: 'no address is set' }
        const refused = await setSecret(owner, SECRET)

        expect([refused.status, refused.body.code]).toEqual([403, 'auth.passkey_unavailable'])
        expect(named(refused.body)).toEqual(['auth.passkey_unavailable.older_release'])
    })

    it('judges the sign-in the session has once the body is in, however long it is held back', async () => {
        const owner = person('owner')
        const body = heldBack({ value: SECRET }, () => {
            const signedIn = people.get(owner.cookie.split('=')[1] as string) as Person
            signedIn.passkeyAt = null
        })

        const answered = await app().request(`${BASE}/api/v1/legacy-release/secret`, {
            method: 'PUT',
            // With its length declared, as clients send one, the body is not read until the handler asks.
            headers: {
                ...owner,
                'content-type': 'application/json',
                'content-length': String(JSON.stringify({ value: SECRET }).length)
            },
            body,
            duplex: 'half'
        } as RequestInit)

        expect(answered.status).toBe(403)
        await expect(store.readOrgSecret({ orgId: org }, 'LEGACY_SHARED_SECRET')).resolves.toBeUndefined()
    })

    it.each([
        ['short', 'x'.repeat(31), 'validation.older_release.short'],
        ['long', 'x'.repeat(1025), 'validation.older_release.long'],
        ['spaced at an end', `${SECRET} `, 'validation.older_release.edges'],
        ['on two lines', `${SECRET}\n${SECRET}`, 'validation.older_release.unfit'],
        ['half a pair', `${SECRET}\uD800`, 'validation.older_release.unfit'],
        // The library's own sentence, of a value no page can send.
        ['no text', 5, undefined]
    ])('refuses a value that is %s, without saying it back', async (_name, value, id) => {
        const refused = await setSecret(person('owner'), value)

        expect(refused.status).toBe(422)
        // Said so that it reads on a page too, where no field is called `errors`.
        expect(refused.body.detail).toBe('Fix what is listed and save again.')
        expect(named(refused.body)[1]).toBe(id)
        expect(refused.text).not.toContain(SECRET)
        await expect(store.readOrgSecret({ orgId: org }, 'LEGACY_SHARED_SECRET')).resolves.toBeUndefined()
    })

    it('answers a conflict when another write got there first', async () => {
        const owner = person('owner')
        const server = createRacing()
        const refused = await call(owner, 'PUT', '/secret', { value: SECRET }, server)

        expect([refused.status, refused.body.code]).toEqual([409, 'legacy_shim.changed'])
        expect(named(refused.body)).toEqual(['legacy_shim.changed.secret'])
        expect(events).toEqual([])
    })
})

/** The app over a store whose write of the secret always loses. */
function createRacing() {
    const original = store.writeOrgSecret
    store.writeOrgSecret = async () => false
    const server = app()
    store.writeOrgSecret = original

    return server
}
