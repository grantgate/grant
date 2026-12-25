// SPDX-License-Identifier: Apache-2.0
// The older release route's settings over HTTP: who may see and change them, the checks on what is saved,
// and a secret that only goes in.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSqlite, type Store } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fakeAuth, type Person } from './auth.fixtures.ts'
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

    return { status: response.status, text, body: text ? JSON.parse(text) : undefined }
}

const mapping = { 'acme/web': { project: 'web', artifactField: { web: 'image', mobile: 'runtime' } } }
const save = (headers: Record<string, string>, repositories: unknown, server = app()) =>
    call(headers, 'PUT', '', { repositories }, server)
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
            expect((await call(person('owner'), method, path, body)).status).toBe(200)
            expect((await call(person('admin,owner'), method, path, body)).status).toBe(200)
        }
    )

    it.each(requests)('%s %s: nobody else', async (method, path, body) => {
        expect((await call({ origin: BASE }, method, path, body)).status).toBe(401)

        for (const role of ['admin', 'member', 'ownerx']) {
            const refused = await call(person(role), method, path, body)

            expect([refused.status, refused.body.code]).toEqual([403, 'auth.forbidden'])
        }

        for (const [headers, server] of [
            [person('owner', otherOrg), app()],
            [person('owner'), app({})],
            [person('owner'), app({ organization: 'globex' })]
        ] as const) {
            expect((await call(headers, method, path, body, server)).status).toBe(404)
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
            repositories: ['acme/web']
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
            { pointer: `/repositories/acme~1web/${at}`, code, message: expect.any(String) }
        ])
        await expect(store.getLegacyShimSetting({ orgId: org })).resolves.toBeUndefined()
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
        expect(unread.body.errors[0]).toMatchObject({
            code: 'config_unreadable',
            message:
                'This version of Grant cannot read the published configuration of project web. Upgrade Grant, or publish the configuration again.'
        })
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

        expect((await call(person('owner'), 'PUT', '', long)).status).toBe(413)
    })

    it('says that a saved setting cannot be read, and lets it be saved again', async () => {
        const owner = person('owner')
        await store.saveLegacyShimSetting({ orgId: org }, { repositories: 5 }, now)

        await expect(call(owner, 'GET')).resolves.toMatchObject({
            body: { repositories: {}, readable: false }
        })
        expect((await save(owner, mapping)).status).toBe(200)
        await expect(call(owner, 'GET')).resolves.toMatchObject({ body: { readable: true } })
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
                fingerprint: written.body.secret.fingerprint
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

    it('needs a recent sign-in', async () => {
        const stale = person('owner', org, new Date(now.getTime() - 16 * 60_000))
        const refused = await setSecret(stale, SECRET)

        expect([refused.status, refused.body.code]).toEqual([403, 'auth.step_up_required'])
        await expect(store.readOrgSecret({ orgId: org }, 'LEGACY_SHARED_SECRET')).resolves.toBeUndefined()
        // Reading and saving the mapping do not: no secret passes.
        expect((await call(stale, 'GET')).status).toBe(200)
        expect((await save(stale, mapping)).status).toBe(200)
    })

    it.each([
        ['short', 'x'.repeat(31)],
        ['long', 'x'.repeat(1025)],
        ['spaced at an end', `${SECRET} `],
        ['on two lines', `${SECRET}\n${SECRET}`],
        ['half a pair', `${SECRET}\uD800`],
        ['no text', 5]
    ])('refuses a value that is %s, without saying it back', async (_name, value) => {
        const refused = await setSecret(person('owner'), value)

        expect(refused.status).toBe(422)
        expect(refused.text).not.toContain(SECRET)
        await expect(store.readOrgSecret({ orgId: org }, 'LEGACY_SHARED_SECRET')).resolves.toBeUndefined()
    })

    it('answers a conflict when another write got there first', async () => {
        const owner = person('owner')
        const server = createRacing()
        const refused = await call(owner, 'PUT', '/secret', { value: SECRET }, server)

        expect([refused.status, refused.body.code]).toEqual([409, 'legacy_shim.changed'])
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
