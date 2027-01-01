// SPDX-License-Identifier: Apache-2.0
// `release-ready` of the older release route, through the app and a real database: what each old field
// becomes, and what is answered (.plan/15 §7.3, §7.5).

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Auth } from '@grantgate/auth'
import { newCardJobKey } from '@grantgate/core'
import { openSqlite, type Store } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { byHand, publishConfig } from './legacy-release.fixtures.ts'
import { LEGACY_SECRET_NAME } from './legacy-release-routes.ts'
import { createDescribedApp } from './openapi.fixtures.ts'
import { asIfSent } from './rate-limit.fixtures.ts'
import { createSecretVault } from './secret-vault.ts'

vi.mock('./rate-limit.ts', async (original) =>
    (await import('./rate-limit.fixtures.ts')).watchedRateLimit(original)
)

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
        'acme/hand': { project: 'hand', artifactField: {} },
        'acme/once': { project: 'once', artifactField: {} },
        'acme/strict': { project: 'strict', artifactField: {} }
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
    stored: Partial<Store> = {},
    releases: Partial<Store> = {}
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
                releases: { releases: { ...store, ...releases }, clock, ids },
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

/** The card jobs queued, in order: what the card job reads of each. */
const cardJobs = async () =>
    (await store.listJobs())
        .filter((job) => job.type === 'notify.card')
        .map((job) => job.payload as { releaseId: string; newCard?: boolean })
const queued = async () => (await cardJobs()).length

describe('release-ready', () => {
    it('asks for a new card on every announcement, ones that change nothing too', async () => {
        await expect(send(web)).resolves.toEqual(card)
        await expect(send(web)).resolves.toEqual(card)
        await expect(send({ ...web, release_url: 'https://ci.acme.test/1' })).resolves.toEqual(card)

        const jobs = await cardJobs()

        expect(jobs).toEqual(Array(3).fill({ releaseId: jobs[0]?.releaseId, newCard: true }))
        // Each under a key by which the release's other card jobs find it on its way, the one that changed
        // nothing too.
        const keys = (await store.listJobs())
            .filter((job) => job.type === 'notify.card')
            .map((job) => [job.id, job.dedupeKey])
        expect(keys).toEqual(
            keys.map(([id]) => [id, newCardJobKey(jobs[0]?.releaseId as string, id as string)])
        )
    })

    it('takes no release in an archived project', async () => {
        await store.setProjectArchived(ORG, project, true, now)

        for (const status of ['success', 'failure']) {
            await expect(send({ ...web, status })).resolves.toEqual(
                no(
                    'Project web is archived, so it takes no new releases. Restore it in Grant, then announce again.'
                )
            )
        }
        await expect(found()).resolves.toBeUndefined()
        await expect(queued()).resolves.toBe(0)
    })

    it('asks for no card for a tag that a newer release has replaced', async () => {
        await send({ ...web, release_tag: 'v1.0.0' })
        now = new Date(START.getTime() + 1000)
        await send({ ...web, release_tag: 'v1.1.0' })
        await expect(found('v1.0.0')).resolves.toMatchObject({ status: 'superseded' })
        const before = await queued()

        await expect(send({ ...web, release_tag: 'v1.0.0' })).resolves.toEqual([
            200,
            '{"ok":true,"posted":"none"}'
        ])

        await expect(queued()).resolves.toBe(before)
    })

    it('asks for a new card for a failure too', async () => {
        await send({ ...web, status: 'failure' })
        await expect(send({ ...web, status: 'failure' })).resolves.toEqual(failure)

        expect((await cardJobs()).map(({ newCard }) => newCard)).toEqual([true, true])
    })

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
            authors: [{ name: 'Somchai', login: null, commits: 2 }],
            changes: [{ message: 'fix the thing', sha: '' }],
            changesCount: 1,
            buildUrl: 'https://ci.acme.test/runs/1',
            announcedBy: 'system:legacy_shim'
        })
        await expect(queued()).resolves.toBe(1)
    })

    it('keeps authors as the API does, takes what the API would refuse, and never an address', async () => {
        const authors = [
            { name: `Ann <ann@acme.test> ${'x'.repeat(300)}`, commits: 1, email: 'ann@acme.test' },
            'Bo',
            { name: 'Cy', commits: '7' }
        ]

        await expect(send({ ...web, commit_sha: SHA, authors })).resolves.toEqual(card)

        const release = await found()

        expect(release?.authors.map(({ name, commits }) => [name.slice(0, 5), commits])).toEqual([
            ['Ann x', 1],
            ['Cy', 0]
        ])
        expect(JSON.stringify([release, lines])).not.toContain('ann@acme.test')

        // Nobody named, or nothing sent, takes no authors away.
        for (const nobody of [[{ name: '', commits: 0 }], ['Ann'], [{ name: 'ann@buildhost' }]]) {
            await expect(send({ ...web, commit_sha: SHA, authors: nobody })).resolves.toEqual(card)
        }
        await expect(send({ ...web, commit_sha: SHA, authors: [] })).resolves.toEqual(card)
        await expect(send({ ...web, commit_sha: SHA })).resolves.toEqual(card)
        await expect(found()).resolves.toMatchObject({ revision: 1, authors: release?.authors })
    })

    it('keeps changes as lines, and takes no list away for one that says nothing', async () => {
        const changes = ['Fix the cart (jane@acme.test)\nbody', { message: 'Bump', sha: 'a1b2c3d' }, 7]

        await expect(send({ ...web, commit_sha: SHA, changes })).resolves.toEqual(card)

        const release = await found()

        expect(release?.changes.map(({ message }) => message)).toEqual(['Fix the cart ( )', 'Bump'])
        expect(JSON.stringify([release, lines])).not.toContain('jane@acme.test')

        for (const nothing of [[], [7], [{}], null]) {
            await expect(send({ ...web, commit_sha: SHA, changes: nothing })).resolves.toEqual(card)
        }
        await expect(found()).resolves.toMatchObject({ revision: 1, changes: release?.changes })
    })

    it.each(['run 4 of acme/web', 'http://ci.acme.test/1', 'https://jane:hunter2@ci.acme.test/1'])(
        'takes a good build whose run link is %s, without the link',
        async (run_url) => {
            await expect(send({ ...web, commit_sha: SHA, run_url })).resolves.toEqual(card)
            await expect(found()).resolves.toMatchObject({ status: 'ready', buildUrl: null })
            const warned = lines.flatMap((line: any) => line.warnings ?? [])
            expect(warned.map(({ field }) => field)).toContain('run_url')
            expect(JSON.stringify(lines)).not.toContain('hunter2')
        }
    )

    // The link is another on every run of CI: a field that read it would make each re-run another build, or
    // have it refused, where this route took it. A field of the list could be refused for its size.
    it('keeps the run link and the changes, and gives neither to a field', async () => {
        const release = await strict(
            [
                { key: 'run', label: 'Run', type: 'text', from: 'buildUrl' },
                { key: 'list', label: 'List', type: 'text', from: 'changes' }
            ],
            { reannounce: 'reject' }
        )

        await expect(
            send({ ...build, run_url: ' https://ci.acme.test/1 ', changes: ['one'] })
        ).resolves.toEqual(card)
        await expect(release()).resolves.toMatchObject({
            buildUrl: 'https://ci.acme.test/1',
            changesCount: 1,
            fields: {}
        })
        await expect(
            send({ ...build, run_url: 'https://ci.acme.test/2', changes: ['one'] })
        ).resolves.toEqual(card)
        await expect(release()).resolves.toMatchObject({
            buildUrl: 'https://ci.acme.test/2',
            revision: 1,
            fields: {}
        })
    })

    it('reads the first 5000 changes it is sent', async () => {
        const changes = Array.from({ length: 5001 }, (_, at) => `change ${at}`)

        await expect(send({ ...web, commit_sha: SHA, changes })).resolves.toEqual(card)
        await expect(found()).resolves.toMatchObject({ changesCount: 5000 })
        const warned = lines.flatMap((line: any) => line.warnings ?? [])
        expect(warned).toContainEqual({
            field: 'changes',
            message: 'only the first 5000 changes sent were read'
        })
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

    it('takes no artifact as none for a type the setting names no field for', async () => {
        const bare = { ...web, repository: 'acme/bare', status: 'failure', artifact: '' }

        await expect(send(bare)).resolves.toEqual(failure)
        await expect(found()).resolves.toMatchObject({ fields: { named: 'v1.2.3' } })
    })

    // The artifact of a build that cannot be placed, and what is said about it.
    const unplaced = [
        [
            'a type the setting names no field for',
            { repository: 'acme/bare' },
            'The older release route has no field for the artifact of a web release in project web. Name one in the settings of the route, or send no artifact.'
        ],
        [
            'a field the type no longer has',
            { repository: 'acme/stale' },
            'The older release route puts the artifact of a web release in the field digest, which project web does not have. Fix the settings of the route.'
        ],
        [
            'a value the field cannot hold',
            { artifact: 'not an image' },
            'Image must be an image reference such as registry.example.com/acme/web:v1.4.2, acme/web@sha256:… or acme/web:v1.4.2: a name in lowercase, with a tag, a digest or both'
        ]
    ] as const

    it('ends the refusal of a value as a sentence, before what to do', async () => {
        const [, answer] = await send({ ...web, artifact: 'v1.2.3' })

        expect(JSON.parse(answer as string)).toEqual({
            ok: false,
            error: 'Image must be an image reference such as registry.example.com/acme/web:v1.4.2, acme/web@sha256:… or acme/web:v1.4.2: a name in lowercase, with a tag, a digest or both. Fix the field values and announce again.'
        })
    })

    it.each(unplaced)('refuses a good build with the artifact of %s', async (_, body, reason) => {
        const [status, answer] = await send({ ...web, ...body })

        expect(status).toBe(200)
        expect(JSON.parse(answer as string)).toEqual({ ok: false, error: expect.stringContaining(reason) })
        await expect(found()).resolves.toBeUndefined()
        await expect(queued()).resolves.toBe(0)
    })

    it.each(unplaced)('fails a ready release without the artifact of %s', async (_, body, reason) => {
        await send({ ...web, commit_sha: SHA })
        lines = []

        await expect(send({ ...web, ...body, status: 'cancelled', commit_sha: SHA })).resolves.toEqual(
            failure
        )

        await expect(found()).resolves.toMatchObject({
            status: 'failed',
            fields: { image: 'acme/web:1.2.3' }
        })
        expect(lines).toContainEqual({
            message: 'the older release route announced a release with warnings',
            project: 'web',
            tag: 'v1.2.3',
            warnings: expect.arrayContaining([
                expect.objectContaining({
                    field: expect.stringMatching(/^(artifact|image)$/),
                    message: reason
                })
            ])
        })
        expect(JSON.stringify(lines)).not.toContain('was ignored')
    })

    it.each(unplaced)('records a first build that failed without the artifact of %s', async (_, body) => {
        await expect(send({ ...web, ...body, status: 'failure' })).resolves.toEqual(failure)

        const release = await found()
        expect(release).toMatchObject({ status: 'failed' })
        expect(release?.fields).not.toHaveProperty('image')
        await expect(queued()).resolves.toBe(1)
    })

    it.each([
        ['that is not https', 'http://ci.acme.test/releases/1'],
        ['with no scheme', 'ci.acme.test/releases/1'],
        ['with a space in it', 'https://ci.acme.test/a b'],
        ['longer than the route reads', `https://ci.acme.test/${'a'.repeat(2000)}`]
    ])('fails a ready release without a link %s', async (_, release_url) => {
        await send(web)
        lines = []

        await expect(send({ ...web, status: 'failure', release_url })).resolves.toEqual(failure)

        await expect(found()).resolves.toMatchObject({ status: 'failed', url: null })
        expect(lines).toContainEqual(
            expect.objectContaining({
                warnings: expect.arrayContaining([
                    { field: 'release_url', message: expect.stringContaining('release') }
                ])
            })
        )
    })

    it('leaves out both a link and an artifact that a failed build cannot keep', async () => {
        await expect(
            send({ ...web, status: 'failure', release_url: 'http://a.test', artifact: 'not an image' })
        ).resolves.toEqual(failure)

        await expect(found()).resolves.toMatchObject({ status: 'failed', url: null })
        expect(lines).toContainEqual(
            expect.objectContaining({
                warnings: expect.arrayContaining([
                    expect.objectContaining({ field: 'release_url' }),
                    expect.objectContaining({ field: 'image' })
                ])
            })
        )
    })

    it('takes a blank link as none, and a link with space around it without', async () => {
        await expect(send({ ...web, release_url: '   ' })).resolves.toEqual(card)
        await expect(found()).resolves.toMatchObject({ url: null })
        await expect(
            send({ ...web, release_tag: 'v1.2.4', release_url: ' https://ci.acme.test/releases/2\n' })
        ).resolves.toEqual(card)
        await expect(found('v1.2.4')).resolves.toMatchObject({
            url: 'https://ci.acme.test/releases/2',
            fields: { link: 'https://ci.acme.test/releases/2' }
        })
    })

    it.each<[string, unknown]>([
        ['artifact', 5],
        ['artifact', 'x'.repeat(2001)],
        ['release_url', 5],
        ['run_url', {}],
        ['changes', 'one'],
        ['authors', {}]
    ])('records a failed build without a %s that is not of its kind', async (field, value) => {
        await send(web)

        await expect(send({ ...web, status: 'failure', [field]: value })).resolves.toEqual(failure)

        await expect(found()).resolves.toMatchObject({ status: 'failed' })
        expect(lines).toContainEqual(
            expect.objectContaining({
                warnings: expect.arrayContaining([expect.objectContaining({ field })])
            })
        )
    })

    it.each(['success', 'failure'])(
        'asks for a %s again when others keep writing the release',
        async (status) => {
            await send(web)
            const contended = app(undefined, {}, { updateRelease: async () => undefined })

            const response = await contended.request('/internal/release', {
                method: 'POST',
                body: JSON.stringify({
                    secret: SECRET,
                    kind: 'release-ready',
                    ...web,
                    status,
                    commit_sha: SHA
                })
            })

            expect([response.status, response.headers.get('retry-after'), await response.text()]).toEqual([
                503,
                '5',
                '{"ok":false,"error":"busy, try again"}'
            ])
            await expect(found()).resolves.toMatchObject({ status: 'ready', commitSha: null })
        }
    )

    it.each([{ commit_sha: 'main' }, { commit_sha: ['a'] }])(
        'refuses a failed build too for %j',
        async (bad) => {
            await send(web)

            const [status, answer] = await send({ ...web, status: 'failure', ...bad })

            expect([status, JSON.parse(answer as string).ok]).toEqual([200, false])
            await expect(found()).resolves.toMatchObject({ status: 'ready' })
        }
    )

    /** Project `strict`, with one release type of these fields, and the release a tag of it made. */
    async function strict(fields: object[], lifecycle: object = {}) {
        const id = ids.next()
        await store.createProject({ id, orgId: ORG, slug: 'strict', name: 'Strict', now })
        const types = [
            {
                id: 'web',
                name: 'Web',
                detection: { sources: [{ kind: 'api' }] },
                matching: { tagPattern: { value: 'v*' } },
                lifecycle,
                fields
            }
        ]
        await publishConfig({ store, ids, now, orgId: ORG, projectId: id }, { slug: 'strict', types })

        return () => store.findRelease({ orgId: ORG }, id, 'web', 'v1.0.0')
    }

    const build = { repository: 'acme/strict', release_tag: 'v1.0.0', status: 'success', commit_sha: SHA }
    const readyOnly = { key: 'state', label: 'State', type: 'enum', options: ['ready'], from: 'status' }

    it('fails a ready release though a field that reads the status has no word for failed', async () => {
        const release = await strict([readyOnly])
        await expect(send(build)).resolves.toEqual(card)
        lines = []

        await expect(send({ ...build, status: 'failure' })).resolves.toEqual(failure)

        await expect(release()).resolves.toMatchObject({ status: 'failed' })
        expect(lines).toContainEqual(
            expect.objectContaining({
                warnings: [
                    expect.objectContaining({
                        field: 'state',
                        message: expect.stringContaining('State must be one of')
                    })
                ]
            })
        )
    })

    it('records a failure without each field that cannot hold the tag, commit or link', async () => {
        const number = (key: string, from: string) => ({ key, label: key, type: 'number', from })
        const release = await strict([
            number('named', 'tag'),
            number('sha', 'commit'),
            number('link', 'url'),
            { key: 'kept', label: 'Kept', type: 'text', from: 'status' }
        ])
        const failed = { ...build, status: 'failure', release_url: 'https://ci.acme.test/1' }

        await expect(send(failed)).resolves.toEqual(failure)

        await expect(release()).resolves.toMatchObject({ status: 'failed', fields: { kept: 'failed' } })
    })

    it('records the failure of the same build for a type that takes no re-announcements', async () => {
        // A field that reads the status makes any failure differ from the release: not another build for that.
        const state = { key: 'state', label: 'State', type: 'text', from: 'status' }
        const release = await strict([state], { reannounce: 'reject' })
        await expect(send(build)).resolves.toEqual(card)

        const [, other] = await send({ ...build, status: 'failure', commit_sha: 'a'.repeat(40) })
        expect(JSON.parse(other as string).error).toMatch(/already announced with a different commit/)
        await expect(release()).resolves.toMatchObject({ status: 'ready' })

        await expect(send({ ...build, status: 'failure' })).resolves.toEqual(failure)
        await expect(release()).resolves.toMatchObject({ status: 'failed', fields: { state: 'ready' } })
        expect(lines).toContainEqual(
            expect.objectContaining({ warnings: [expect.objectContaining({ field: 'fields' })] })
        )
    })

    it('keeps the refusal of a type that takes no re-announcements', async () => {
        const id = ids.next()
        await store.createProject({ id, orgId: ORG, slug: 'once', name: 'Once', now })
        const types = [
            {
                id: 'web',
                name: 'Web',
                detection: { sources: [{ kind: 'api' }] },
                matching: { tagPattern: { value: 'v*' } },
                lifecycle: { reannounce: 'reject' }
            }
        ]
        await publishConfig({ store, ids, now, orgId: ORG, projectId: id }, { slug: 'once', types })
        const once = { repository: 'acme/once', release_tag: 'v1.0.0', status: 'success', commit_sha: SHA }
        const release = () => store.findRelease({ orgId: ORG }, id, 'web', 'v1.0.0')
        await expect(send(once)).resolves.toEqual(card)

        const [, answer] = await send({ ...once, status: 'failure', commit_sha: 'a'.repeat(40) })

        expect(JSON.parse(answer as string).error).toMatch(/already announced with a different commit/)
        await expect(release()).resolves.toMatchObject({ status: 'ready' })
        // The same build failing is no re-announcement.
        await expect(send({ ...once, status: 'failure' })).resolves.toEqual(failure)
        await expect(release()).resolves.toMatchObject({ status: 'failed' })
    })

    it('takes an announcement with other authors where the type takes no re-announcements', async () => {
        const release = await strict([], { reannounce: 'reject' })
        const by = (name: string) => [{ name, commits: 1 }]

        await expect(send({ ...build, authors: by('Ann') })).resolves.toEqual(card)
        lines = []

        await expect(send({ ...build, authors: by('Bo') })).resolves.toEqual(card)
        await expect(release()).resolves.toMatchObject({ revision: 1, authors: [{ name: 'Ann' }] })
        expect(lines).toContainEqual(
            expect.objectContaining({ warnings: [expect.objectContaining({ field: 'authors' })] })
        )

        await expect(send({ ...build, status: 'failure', authors: by('Bo') })).resolves.toEqual(failure)
        await expect(release()).resolves.toMatchObject({ status: 'failed', authors: [{ name: 'Ann' }] })
        // Another commit is still another build.
        const [, other] = await send({ ...build, commit_sha: 'a'.repeat(40), authors: by('Bo') })
        expect(JSON.parse(other as string).error).toMatch(/already announced with a different commit/)
    })

    it('leaves authors out of a failure only where they are what the type refuses', async () => {
        const state = { key: 'state', label: 'State', type: 'text', from: 'status' }
        const release = await strict([state], { reannounce: 'reject' })
        const by = (name: string) => [{ name, commits: 1 }]
        const failed = { ...build, status: 'failure' }
        const left = () => lines.flatMap((line: any) => line.warnings ?? []).map(({ field }) => field)

        await expect(send({ ...build, authors: by('Ann') })).resolves.toEqual(card)
        lines = []

        // The field that reads the status is what differs: the same authors are sent on.
        await expect(send({ ...failed, authors: by('Ann') })).resolves.toEqual(failure)
        expect(left()).toEqual(['fields'])
        lines = []

        await expect(send({ ...failed, authors: by('Bo') })).resolves.toEqual(failure)
        expect(left()).toEqual(['fields', 'authors'])
        await expect(release()).resolves.toMatchObject({ status: 'failed', authors: [{ name: 'Ann' }] })
    })

    it('leaves out only the lists that a type taking no re-announcements refuses', async () => {
        const release = await strict([], { reannounce: 'reject' })
        const by = (name: string) => [{ name, commits: 1 }]
        const left = () => lines.flatMap((line: any) => line.warnings ?? []).map(({ field }) => field)
        const sent = async (body: object) => {
            lines = []
            await expect(send({ ...build, ...body })).resolves.toEqual(card)
            return left()
        }
        const kept = { authors: [{ name: 'Ann' }], changes: [{ message: 'one' }] }

        await sent({ authors: by('Ann') })
        // The first list a release is told is added, though the authors sent with it are another.
        await expect(sent({ authors: by('Bo'), changes: ['one'] })).resolves.toEqual(['authors'])
        await expect(release()).resolves.toMatchObject({ revision: 1, ...kept })
        await expect(sent({ authors: by('Ann'), changes: ['two'] })).resolves.toEqual(['changes'])
        await expect(sent({ authors: by('Bo'), changes: ['two'] })).resolves.toEqual(['authors', 'changes'])
        await expect(sent({ changes: ['two'] })).resolves.toEqual(['changes'])
        await expect(release()).resolves.toMatchObject({ revision: 1, ...kept })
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
            warnings: [
                {
                    field: 'build',
                    message: expect.stringContaining('default'),
                    words: { id: 'release.default_unfit.number' }
                }
            ]
        })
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
    ])('names the patterns when no type takes the tag %j (PV-11)', async (tag, error) => {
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

    it('says of a build that waits only what it waits for, and logs the rest', async () => {
        const [status, answer] = await send({
            ...web,
            release_tag: 'mobile-9',
            artifact: undefined,
            changes: ['Ask ann@acme.test'],
            run_url: 'run 9'
        })

        expect([status, JSON.parse(answer as string)]).toEqual([
            200,
            {
                ok: false,
                error: 'runtime is required before the release can be ready: it stays building until an announce sends it'
            }
        ])
        const warned = lines.flatMap((line: any) => line.warnings ?? [])
        expect(warned.map(({ field }) => field).sort()).toEqual(['changes', 'run_url'])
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

        const announce = () => send(web, server)

        await expect(asIfSent(29, announce)).resolves.toEqual(card)
        await expect(announce()).resolves.toEqual(card)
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
