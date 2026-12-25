// SPDX-License-Identifier: Apache-2.0
// `release-ready` of the older release route, through the app and a real database: what each old field
// becomes, and what is answered (.plan/15 §7.3, §7.5).

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Auth } from '@grantgate/auth'
import { openSqlite, type Store } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { byHand, publishConfig } from './legacy-release.fixtures.ts'
import { LEGACY_SECRET_NAME } from './legacy-release-routes.ts'
import { createDescribedApp } from './openapi.fixtures.ts'
import { createSecretVault } from './secret-vault.ts'

const ORG = '00000000-0000-7000-8000-000000000001'
const SECRET = 'correct-horse-battery-staple-correct-horse'
const SHA = 'ABCDEF0123456789abcdef0123456789ABCDEF01'
const vault = createSecretVault([Buffer.alloc(32, 7).toString('base64')])
const START = new Date('2026-12-25T00:00:00.000Z')
let now = START
const clock = { now: () => now }

let next = 1000
const ids = { next: () => `00000000-0000-7000-8000-${String(++next).padStart(12, '0')}` }

let dir: string
let store: Store
let project: string
let lines: object[]

const setting = {
    secretName: LEGACY_SECRET_NAME,
    repositories: {
        'acme/web': { project: 'web', artifactField: { web: 'image', mobile: 'runtime' } },
        'acme/bare': { project: 'web', artifactField: {} },
        'acme/stale': { project: 'web', artifactField: { web: 'digest' } },
        'acme/draft': { project: 'draft', artifactField: {} },
        'acme/gone': { project: 'gone', artifactField: {} },
        'acme/hand': { project: 'hand', artifactField: {} }
    }
}

beforeEach(async () => {
    now = START
    dir = mkdtempSync(join(tmpdir(), 'grant-legacy-'))
    store = openSqlite(join(dir, 'grant.db'))
    lines = []
    project = ids.next()

    await store.createProject({ id: project, orgId: ORG, slug: 'web', name: 'Web', now })
    await store.createProject({ id: ids.next(), orgId: ORG, slug: 'draft', name: 'Draft', now })
    await publishConfig({ store, ids, now, orgId: ORG, projectId: project })
    const hand = ids.next()
    await store.createProject({ id: hand, orgId: ORG, slug: 'hand', name: 'Hand', now })
    await publishConfig({ store, ids, now, orgId: ORG, projectId: hand }, { slug: 'hand', types: byHand })
    await store.saveLegacyShimSetting({ orgId: ORG }, setting, now)

    const secretId = ids.next()
    await store.writeOrgSecret(
        { orgId: ORG },
        {
            id: secretId,
            name: LEGACY_SECRET_NAME,
            version: 1,
            ...vault.seal({ orgId: ORG, secretId, version: 1 }, SECRET)
        },
        ids.next(),
        now
    )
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
        baseUrl: 'https://grant.test',
        identity: {
            auth: { handler: async () => new Response() } as unknown as Auth,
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
                    findOrganizationBySlug: async (slug) => (slug === 'acme' ? ORG : undefined),
                    ...stored
                },
                vault,
                releases: { releases: store, clock, ids },
                log: { info: write, warn: write, error: write }
            }
        }
    })
}

async function send(body: Record<string, unknown>, server = app()) {
    const response = await server.request('/internal/release', {
        method: 'POST',
        body: JSON.stringify({ secret: SECRET, kind: 'release-ready', ...body })
    })

    return [response.status, await response.text()]
}

const web = { repository: 'acme/web', release_tag: 'v1.2.3', status: 'success', artifact: 'acme/web:1.2.3' }
const card = [200, '{"ok":true,"posted":"card"}']
const failure = [200, '{"ok":true,"posted":"failure"}']
const no = (error: string) => [200, JSON.stringify({ ok: false, error })]

const found = (tag = 'v1.2.3', type = 'web') => store.findRelease({ orgId: ORG }, project, type, tag)

const queued = async () =>
    (await store.claimJobs('test', 20, new Date(now.getTime() + 1000), ['notify.card'])).length

describe('release-ready', () => {
    it('announces a release from the old fields, and queues its card', async () => {
        await expect(
            send({
                ...web,
                commit_sha: SHA,
                release_url: 'https://ci.acme.test/releases/v1.2.3',
                run_url: 'https://ci.acme.test/runs/1',
                changes: ['fix the thing'],
                authors: [{ name: 'Somchai', commits: 2 }]
            })
        ).resolves.toEqual(card)

        await expect(found()).resolves.toMatchObject({
            status: 'ready',
            source: 'api',
            commitSha: SHA.toLowerCase(),
            url: 'https://ci.acme.test/releases/v1.2.3',
            fields: { image: 'acme/web:1.2.3' },
            announcedBy: 'system:legacy_shim'
        })
        await expect(queued()).resolves.toBe(1)
    })

    it.each(['failure', 'cancelled', 'skipped', '', undefined])(
        'takes the status %j as a failed build',
        async (status) => {
            await expect(send({ ...web, status })).resolves.toEqual(failure)
            await expect(found()).resolves.toMatchObject({ status: 'failed' })
            await expect(queued()).resolves.toBe(1)
        }
    )

    it('fails a ready release when a later build of its tag fails, for another commit too', async () => {
        await send({ ...web, commit_sha: SHA })

        await expect(send({ ...web, status: 'failure', commit_sha: 'a'.repeat(40) })).resolves.toEqual(
            failure
        )
        await expect(found()).resolves.toMatchObject({ status: 'failed', commitSha: 'a'.repeat(40) })
    })

    it('puts the artifact where the type’s field reads it from', async () => {
        await expect(send({ ...web, release_tag: 'mobile-7', artifact: '49.0.0' })).resolves.toEqual(card)

        await expect(found('mobile-7', 'mobile')).resolves.toMatchObject({ fields: { runtime: '49.0.0' } })
    })

    it('refuses an artifact for a type the setting names no field for, and takes none as none', async () => {
        const bare = { ...web, repository: 'acme/bare', status: 'failure' }

        await expect(send(bare)).resolves.toEqual(
            no(
                'The older release route has no field for the artifact of a web release in project web. Name one in the settings of the route, or send no artifact.'
            )
        )
        await expect(found()).resolves.toBeUndefined()

        await expect(send({ ...bare, artifact: '' })).resolves.toEqual(failure)
        await expect(found()).resolves.toMatchObject({ fields: { named: 'v1.2.3' } })
    })

    it('gives fields that read the tag, commit, link or status what the API would give them', async () => {
        await expect(
            send({ ...web, commit_sha: SHA, release_url: 'https://ci.acme.test/releases/v1.2.3' })
        ).resolves.toEqual(card)

        await expect(found()).resolves.toMatchObject({
            fields: {
                image: 'acme/web:1.2.3',
                link: 'https://ci.acme.test/releases/v1.2.3',
                sha: SHA,
                named: 'v1.2.3',
                state: 'ready'
            }
        })
    })

    it('logs the warnings of an announcement it took', async () => {
        await expect(send(web)).resolves.toEqual(card)

        expect(lines).toContainEqual({
            message: 'the older release route announced a release with warnings',
            project: 'web',
            tag: 'v1.2.3',
            warnings: [{ field: 'build', message: expect.stringContaining('default') }]
        })
    })

    it('says so when the setting names a field the type no longer has', async () => {
        await expect(send({ ...web, repository: 'acme/stale' })).resolves.toEqual(
            no(
                'The older release route puts the artifact of a web release in the field digest, which project web does not have. Fix the settings of the route.'
            )
        )
        await expect(found()).resolves.toBeUndefined()
    })

    it.each(['acme/other', 'ACME/web', 'constructor', '__proto__', 'toString', ''])(
        'does not deploy the repository %j',
        async (repository) => {
            await expect(send({ ...web, repository })).resolves.toEqual(
                no(`${repository} is not a repository this app deploys`)
            )
        }
    )

    it('deploys no repository while nothing is saved, and none when the field is missing', async () => {
        await expect(send({ release_tag: 'v1.2.3' })).resolves.toEqual(
            no(' is not a repository this app deploys')
        )
        await store.saveLegacyShimSetting(
            { orgId: ORG },
            { secretName: LEGACY_SECRET_NAME, repositories: {} },
            now
        )
        await expect(send(web)).resolves.toEqual(no('acme/web is not a repository this app deploys'))
    })

    it.each([
        ['rel-1', '"\\"rel-1\\" does not name a release of acme/web. Expected v* or mobile-*"'],
        ['a"b ก', '"\\"a\\"b ก\\" does not name a release of acme/web. Expected v* or mobile-*"']
    ])('names the patterns when no type takes the tag %j', async (tag, error) => {
        await expect(send({ ...web, release_tag: tag })).resolves.toEqual([
            200,
            `{"ok":false,"error":${error}}`
        ])
        await expect(queued()).resolves.toBe(0)
    })

    it.each([
        [{ artifact: 5 }, '"artifact" must be text of at most 2000 characters'],
        [{ commit_sha: ['a'] }, '"commit_sha" must be text of at most 100 characters'],
        [
            { release_url: `https://a.test/${'x'.repeat(2000)}` },
            '"release_url" must be text of at most 2000 characters'
        ],
        [{ run_url: {} }, '"run_url" must be text of at most 2000 characters'],
        [{ changes: 'one' }, '"changes" must be a list'],
        [{ authors: {} }, '"authors" must be a list']
    ])('refuses %j before announcing', async (bad, error) => {
        await expect(send({ ...web, ...bad })).resolves.toEqual(no(error))
        await expect(found()).resolves.toBeUndefined()
    })

    it('takes null and empty values as left out', async () => {
        await expect(
            send({ ...web, commit_sha: '', release_url: null, run_url: null, changes: null, authors: null })
        ).resolves.toEqual(card)
    })

    it.each([
        [{ artifact: '' }, 'Required fields are missing: image.'],
        [{ commit_sha: 'main' }, 'main is not a commit SHA.'],
        [{ release_url: 'http://ci.acme.test' }, 'The release URL must be an https:// URL.'],
        [{ release_tag: ' v1.2.3' }, 'The tag has spaces at its start or end.']
    ])('answers the announcement’s own refusal for %j', async (bad, error) => {
        const [status, body] = await send({ ...web, ...bad })

        expect([status, JSON.parse(body as string)]).toEqual([
            200,
            { ok: false, error: expect.stringContaining(error.slice(0, -1)) }
        ])
        await expect(queued()).resolves.toBe(0)
    })

    it('does not answer that a card was posted for a release that waits for a field', async () => {
        await expect(send({ ...web, release_tag: 'mobile-8', artifact: undefined })).resolves.toEqual(
            no(
                'runtime is required before the release can be ready: it stays building until an announce sends it'
            )
        )
        await expect(found('mobile-8', 'mobile')).resolves.toMatchObject({ status: 'building' })
    })

    it('does not answer that a card was posted for a rebuild of a replaced release that waits', async () => {
        const mobile = { ...web, release_tag: 'mobile-1', artifact: '1.0', commit_sha: 'a'.repeat(40) }
        await expect(send(mobile)).resolves.toEqual(card)
        now = new Date(START.getTime() + 1000)
        await expect(send({ ...mobile, release_tag: 'mobile-2' })).resolves.toEqual(card)
        await expect(found('mobile-1', 'mobile')).resolves.toMatchObject({ status: 'superseded' })

        await expect(send({ ...mobile, artifact: undefined, commit_sha: SHA })).resolves.toEqual(
            no(
                'runtime is required before the release can be ready: it stays building until an announce sends it'
            )
        )
        await expect(found('mobile-1', 'mobile')).resolves.toMatchObject({
            status: 'superseded',
            buildPending: true
        })
    })

    it('says that no card comes for a success of a tag that a newer release replaced', async () => {
        await send({ ...web, release_tag: 'v1.0.0' })
        now = new Date(START.getTime() + 1000)
        await send({ ...web, release_tag: 'v1.1.0' })
        lines = []

        await expect(send({ ...web, release_tag: 'v1.0.0' })).resolves.toEqual([
            200,
            '{"ok":true,"posted":"none"}'
        ])

        await expect(found('v1.0.0')).resolves.toMatchObject({ status: 'superseded' })
        expect(lines).toContainEqual({
            message: 'the older release route took a release that a newer one has replaced: it has no card',
            project: 'web',
            tag: 'v1.0.0'
        })
        // Its failure is news again, with a card of its own.
        await expect(send({ ...web, release_tag: 'v1.0.0', status: 'failure' })).resolves.toEqual(failure)
        await expect(found('v1.0.0')).resolves.toMatchObject({ status: 'failed' })
    })

    it('passes on what to do about a refusal, such as a type that takes nothing from the API', async () => {
        const [status, body] = await send({ repository: 'acme/hand', release_tag: 'v1', status: 'success' })

        expect([status, JSON.parse(body as string).error]).toEqual([
            200,
            expect.stringMatching(
                /^No release type in this project takes releases from api\. .*detection sources\.$/
            )
        ])
    })

    it('tells a configuration it cannot read from one never published', async () => {
        const newer = app(undefined, {
            getPublished: async (id) => {
                const published = await store.getPublished(id)

                return published && { ...published, document: { schemaVersion: 999 } }
            }
        })

        await expect(send(web, newer)).resolves.toEqual(
            no(
                'This version of Grant cannot read the published configuration of project web. Upgrade Grant, or publish the configuration again.'
            )
        )
    })

    it('says so for a mapped project that is gone or was never published', async () => {
        await expect(send({ ...web, repository: 'acme/gone' })).resolves.toEqual(
            no(
                'The project gone that acme/gone is mapped to does not exist. Fix the settings of the older release route.'
            )
        )
        await expect(send({ ...web, repository: 'acme/draft' })).resolves.toEqual(
            no('Project draft has no published configuration. Publish it in Grant.')
        )
    })

    it('answers the fixed text for a setting that cannot be read', async () => {
        await store.saveLegacyShimSetting({ orgId: ORG }, { repositories: 'acme' }, now)

        await expect(send(web)).resolves.toEqual(no('internal error; see the server log'))
    })

    it('takes 30 announcements of a project a minute', async () => {
        const server = app()

        for (let i = 0; i < 30; i++) {
            await expect(send(web, server)).resolves.toEqual(card)
        }

        await expect(send(web, server)).resolves.toEqual([429, '{"ok":false,"error":"too many requests"}'])
    })

    it('is off without the variable', async () => {
        const off = createDescribedApp({ version: 'test', baseUrl: 'https://grant.test' })

        await expect(send(web, app({}))).resolves.toEqual([404, '{"error":"not found"}'])
        await expect(found()).resolves.toBeUndefined()
        // Without a database there is no route at all.
        expect((await off.request('/internal/release', { method: 'POST' })).status).toBe(404)
    })
})
