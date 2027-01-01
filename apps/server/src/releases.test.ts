// SPDX-License-Identifier: Apache-2.0
// Announcing releases over HTTP (.plan/09 §7.1, §13.4): the real SQLite store, token format and announce use
// case, against a project whose configuration is published the way the config pipeline publishes it.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Auth } from '@grantgate/auth'
import { createApiTokens } from '@grantgate/auth'
import { runCli } from '@grantgate/cli'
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
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type AuditEvent, createAuditRecorder } from './audit-record.ts'
import { seatMember } from './auth.fixtures.ts'
import { createDescribedApp as createApp } from './openapi.fixtures.ts'
import { rateLimit } from './rate-limit.ts'
import { ANNOUNCE_BODY_LIMIT, type ReleaseEvent } from './releases.ts'

const BASE = 'https://grant.test'
let now = new Date('2026-12-09T10:00:00Z')
const clock = { now: () => now }
const ids = uuidv7Generator(clock)
const GITHUB = '0193f2c4-0000-7000-8000-00000000c0de'
const SHA = 'a'.repeat(40)

/** A project whose `web` releases come from CI, and whose `app` releases only from tag pushes. */
function documentOf(slug: string) {
    return {
        schemaVersion: SCHEMA_VERSION,
        project: { slug, name: slug },
        sources: [{ id: 'repo', connection: GITHUB, kind: 'github', repo: 'acme/web' }],
        environments: [{ id: 'production', name: 'Production' }],
        releaseTypes: [
            {
                id: 'web',
                name: 'Web',
                detection: { sources: [{ kind: 'api' }] },
                matching: { tagPattern: { value: 'v*' } },
                fields: [
                    { key: 'image', label: 'Image', type: 'text' },
                    { key: 'artifact', label: 'Artifact', type: 'url', from: 'artifact.url' }
                ]
            },
            {
                id: 'app',
                name: 'App',
                detection: { sources: [{ kind: 'scm_tag', source: 'repo' }] },
                matching: { tagPattern: { value: 'app-v*' } }
            }
        ],
        actions: [
            {
                id: 'deploy',
                label: 'Deploy',
                availability: { releaseTypes: ['web'], environments: ['production'] },
                executor: {
                    connection: GITHUB,
                    kind: 'github.workflow_dispatch',
                    config: { workflow: 'deploy.yml' }
                },
                mapping: { tag: '{{ release.tag }}' }
            }
        ]
    }
}

/** A published usage needs its connection (.plan/10 D-10.31). */
async function connectionFor(store: Store, orgId: string, id: string) {
    if (!(await store.getConnection({ orgId }, id))) {
        await store.createConnection({
            id,
            orgId,
            kind: 'github',
            name: 'GitHub',
            config: {},
            connectorVersion: '0.0.0',
            createdBy: ids.next(),
            now: new Date('2026-12-09T00:00:00Z'),
            secrets: []
        })
    }
}

async function publish(store: Store, orgId: string, projectId: string, slug: string) {
    const { config, issues } = parseConfig(documentOf(slug))

    await connectionFor(store, orgId, GITHUB)

    if (!config) {
        throw new Error(JSON.stringify(issues))
    }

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

    if (!opened.created) {
        throw new Error('expected a new draft')
    }

    const result = await store.publish({
        id: opened.draft.id,
        expectedStatus: 'draft',
        expectedVersion: opened.draft.draftVersion,
        document: config,
        documentHash: await documentHash(config),
        schemaVersion: SCHEMA_VERSION,
        changeSummary: summarizeChanges(diffConfig({}, config), undefined, config),
        projections: projectConfig(config),
        project: { slug, name: slug, icon: null, color: null, description: null },
        publishedBy: 'alice',
        now
    })

    if (!result.published) {
        throw new Error(`publish failed: ${result.reason}`)
    }
}

/** The part of a stored document the tests below change. */
interface Stored {
    schemaVersion?: number
    releaseTypes: Array<{ detection: { sources: Array<{ conclusion?: unknown }> }; lifecycle?: unknown }>
}

describe('POST /api/v1/projects/{project}/releases', () => {
    let dir: string
    let store: Store
    let app: ReturnType<typeof createApp>
    const org = ids.next()
    const project = ids.next()
    const unpublished = ids.next()
    const tokens = createApiTokens()

    async function issue(
        projectId = project,
        scopes: Array<'release.create' | 'action.run'> = ['release.create']
    ) {
        const issued = await tokens.issue('ci')
        const id = ids.next()

        await store.createApiToken({
            id,
            orgId: org,
            kind: 'ci',
            projectId,
            userId: null,
            name: 'ci',
            prefix: issued.prefix,
            last4: issued.last4,
            scopes,
            source: 'manual',
            expiresAt: new Date(now.getTime() + 86_400_000),
            createdBy: null,
            createdAt: now,
            hash: issued.hash
        })

        return { token: issued.token, id }
    }

    function build(
        limit?: ReturnType<typeof rateLimit>,
        getPublished?: Store['getPublished'],
        onReleaseEvent?: (event: ReleaseEvent) => void
    ) {
        return createApp({
            version: '0.0.0-test',
            baseUrl: BASE,
            identity: {
                // No session in these tests: a CI token is all an announce takes.
                auth: { handler: async () => new Response(null, { status: 404 }) } as unknown as Auth,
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
                tokens: {
                    ports: { apiTokens: store, tokens, clock, ids },
                    projects: getPublished
                        ? {
                              findProject: (orgId, ref) => store.findProject(orgId, ref),
                              getPublished
                          }
                        : store,
                    releases: { releases: store, clock, ids },
                    ...(onReleaseEvent && { onReleaseEvent }),
                    ...(limit && { announceLimit: limit })
                }
            }
        })
    }

    beforeEach(async () => {
        now = new Date('2026-12-09T10:00:00Z')
        dir = mkdtempSync(join(tmpdir(), 'grant-releases-'))
        store = openSqlite(join(dir, 'grant.db'))
        seatMember(store, { id: ids.next(), userId: ids.next(), organizationId: org, role: 'owner' })
        await store.createProject({ id: project, orgId: org, slug: 'web', name: 'web', now })
        await store.createProject({ id: unpublished, orgId: org, slug: 'draft', name: 'draft', now })
        await publish(store, org, project, 'web')
        app = build()
    })

    afterEach(async () => {
        await store.close()
        rmSync(dir, { recursive: true, force: true })
    })

    const announce = (token: string | undefined, body: unknown, ref = 'web', target = app) =>
        target.request(`${BASE}/api/v1/projects/${ref}/releases`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                ...(token && { authorization: `Bearer ${token}` })
            },
            body: typeof body === 'string' ? body : JSON.stringify(body)
        })

    it('records an announcement once, nothing for the same send, and a change as announced again', async () => {
        const { token, id } = await issue()
        const recorded: Promise<void>[] = []
        const recorder = createAuditRecorder({
            audit: store,
            clock,
            ids,
            log: { error: () => {} }
        })
        const told = (event: ReleaseEvent) => void recorded.push(recorder.record(event as AuditEvent))
        const target = build(undefined, undefined, told)
        const rows = async () => {
            await Promise.all(recorded)
            recorded.length = 0
            return store.listAuditEvents({ orgId: org, limit: 20 })
        }

        expect((await announce(token, { tag: 'v1.2.3' }, 'web', target)).status).toBe(201)
        expect(await rows()).toMatchObject([
            {
                action: 'release.announced',
                actorType: 'token',
                actorId: id,
                subjectType: 'release',
                projectId: project,
                payload: { tag: 'v1.2.3', source: 'api' }
            }
        ])
        // The same send changes nothing, so nothing more is recorded.
        expect((await announce(token, { tag: 'v1.2.3' }, 'web', target)).status).toBe(200)
        expect(await rows()).toHaveLength(1)
        // A changed status is announced again.
        expect((await announce(token, { tag: 'v1.2.3', status: 'failed' }, 'web', target)).status).toBe(200)
        expect((await rows()).map((row) => row.action)).toEqual(['release.reannounced', 'release.announced'])
    })

    it('announces a release, and answers the same announce again without changing it', async () => {
        const { token, id } = await issue()
        const body = {
            tag: 'v1.2.3',
            commit: SHA.toUpperCase(),
            ref: 'refs/heads/main',
            url: 'https://ci.acme.test/runs/1',
            attempt: 1,
            fields: { image: 'registry.acme.test/web:1.2.3' },
            artifact: { url: 'https://cdn.acme.test/web-1.2.3.tgz' }
        }
        const created = await announce(token, body)

        expect(created.status).toBe(201)
        const first = (await created.json()) as { outcome: string; release: { id: string } }
        expect(first).toEqual({
            outcome: 'created',
            release: {
                id: expect.any(String),
                projectId: project,
                type: 'web',
                tag: 'v1.2.3',
                version: '1.2.3',
                commitSha: SHA,
                ref: 'refs/heads/main',
                url: 'https://ci.acme.test/runs/1',
                status: 'ready',
                revision: 1,
                fields: {
                    image: 'registry.acme.test/web:1.2.3',
                    artifact: 'https://cdn.acme.test/web-1.2.3.tgz'
                },
                authors: [],
                buildUrl: null,
                changesCount: 0,
                readyAt: now.toISOString(),
                createdAt: now.toISOString(),
                updatedAt: now.toISOString()
            },
            warnings: []
        })

        const again = await announce(token, body)

        expect(again.status).toBe(200)
        expect(await again.json()).toMatchObject({ outcome: 'unchanged', release: { id: first.release.id } })
        expect(await store.findRelease({ orgId: org }, project, 'web', 'v1.2.3')).toMatchObject({
            announcedBy: `token:${id}`,
            source: 'api',
            buildAttempt: 1
        })
    })

    it('takes no release in an archived project, until it is restored', async () => {
        const { token } = await issue()
        await store.setProjectArchived(org, project, true, now)

        const refused = await announce(token, { tag: 'v1.2.3' })

        expect(refused.status).toBe(409)
        expect(await refused.json()).toMatchObject({
            code: 'project.archived',
            detail: 'Project web is archived, so it takes no new releases.',
            hint: expect.stringContaining('{"archived": false}'),
            words: { id: 'project.archived.releases', params: { slug: 'web', next: 'announce' } }
        })
        expect(await store.findRelease({ orgId: org }, project, 'web', 'v1.2.3')).toBeUndefined()

        await store.setProjectArchived(org, project, false, now)
        expect((await announce(token, { tag: 'v1.2.3' })).status).toBe(201)
    })

    it('takes no release whose body arrives after its project was archived', async () => {
        const { token } = await issue()
        // Sent once the token and the project of the path have been read.
        const body = new ReadableStream<Uint8Array>(
            {
                async pull(controller) {
                    await store.setProjectArchived(org, project, true, now)
                    controller.enqueue(new TextEncoder().encode(JSON.stringify({ tag: 'v1.2.3' })))
                    controller.close()
                }
            },
            { highWaterMark: 0 }
        )

        const refused = await app.request(`${BASE}/api/v1/projects/web/releases`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
            body,
            duplex: 'half'
        } as RequestInit)

        expect(refused.status).toBe(409)
        expect(await refused.json()).toMatchObject({ code: 'project.archived' })
        expect(await store.findRelease({ orgId: org }, project, 'web', 'v1.2.3')).toBeUndefined()
    })

    it('moves a building release to ready, and says which fields it ignored', async () => {
        const { token } = await issue()

        expect((await announce(token, { tag: 'v2.0.0', status: 'building' })).status).toBe(201)

        const ready = await announce(token, { tag: 'v2.0.0', fields: { imag: 'typo' } })

        expect(ready.status).toBe(200)
        expect(await ready.json()).toMatchObject({
            outcome: 'status_changed',
            release: { status: 'ready' },
            warnings: [{ field: 'imag', message: 'imag is not a field of this release type and was ignored' }]
        })
    })

    it('explains why a tag does not become a release', async () => {
        const { token } = await issue()
        const cases: Array<[unknown, number, string]> = [
            [{ tag: 'nightly' }, 422, 'release.no_matching_type'],
            [{ tag: 'v1.0.0', type: 'docs' }, 422, 'release.unknown_type'],
            [{ tag: 'app-v1.0.0', type: 'app' }, 422, 'release.source_not_accepted'],
            [{ tag: 'v1.0.0', commit: 'not-a-sha' }, 422, 'release.invalid_commit'],
            [{ tag: 'v1.0.0', attempt: 0 }, 422, 'release.invalid_attempt']
        ]

        for (const [body, status, code] of cases) {
            const response = await announce(token, body)

            expect(response.status, code).toBe(status)
            expect(response.headers.get('content-type')).toBe('application/problem+json')
            expect(await response.json()).toMatchObject({ code, detail: expect.any(String) })
        }

        const unmatched = (await (await announce(token, { tag: 'nightly' })).json()) as Record<
            string,
            unknown
        >
        expect(unmatched).toMatchObject({
            hint: 'Expected a tag like v*.',
            details: { expected: [{ type: 'web', pattern: 'v*' }] }
        })
    })

    it('keeps the authors it is sent, and no email address anywhere', async () => {
        const { token } = await issue()
        const body = {
            tag: 'v3.0.0',
            authors: [
                { name: 'Bo <bo@acme.test>', commits: 1 },
                { name: 'Ann', login: 'ann', commits: 6, email: 'ann@acme.test' }
            ]
        }
        const response = await announce(token, body)

        expect(response.status).toBe(201)

        const answer = (await response.json()) as { release: { id: string } }

        expect(answer).toMatchObject({
            release: {
                authors: [
                    { name: 'Ann', login: 'ann', commits: 6 },
                    { name: 'Bo', login: null, commits: 1 }
                ]
            },
            warnings: [{ field: 'authors' }, { field: 'authors' }]
        })

        const events = await store.listReleaseEvents({ orgId: org }, answer.release.id)
        const kept = await store.findRelease({ orgId: org }, project, 'web', 'v3.0.0')

        expect(JSON.stringify([answer, events, kept])).not.toContain('acme.test')
        // Left out, they stay; an empty list is a change to none.
        expect(await (await announce(token, { tag: 'v3.0.0' })).json()).toMatchObject({
            outcome: 'unchanged',
            release: { authors: [{ name: 'Ann' }, { name: 'Bo' }] }
        })
        expect(await (await announce(token, { tag: 'v3.0.0', authors: [] })).json()).toMatchObject({
            outcome: 'reannounced',
            release: { revision: 2, authors: [] }
        })
    })

    it('announces a release with more authors than it keeps, and says so', async () => {
        const { token } = await issue()
        const authors = Array.from({ length: 101 }, (_, at) => ({ name: `a${at}`, commits: at }))
        const response = await announce(token, { tag: 'v3.0.0', authors })

        expect(response.status).toBe(201)

        const answer = (await response.json()) as { release: { authors: unknown[] }; warnings: unknown }

        expect(answer.release.authors).toHaveLength(100)
        expect(answer.warnings).toEqual([{ field: 'authors', message: expect.stringContaining('only') }])
    })

    it('refuses authors of the wrong shape, pointing at each, and keeps none', async () => {
        const { token } = await issue()
        const cases: Array<[unknown, string]> = [
            ['Ann', '/authors'],
            [['Ann'], '/authors/0'],
            [[{ login: 'ann' }], '/authors/0/name'],
            [[{ name: 'a'.repeat(201) }], '/authors/0/name'],
            [[{ name: 'Ann', login: 7 }], '/authors/0/login'],
            [[{ name: 'Ann', commits: -1 }], '/authors/0/commits'],
            [[{ name: 'Ann', commits: 1.5 }], '/authors/0/commits'],
            [Array.from({ length: 1001 }, () => ({ name: 'Ann' })), '/authors']
        ]

        for (const [authors, pointer] of cases) {
            const response = await announce(token, { tag: 'v3.0.0', authors })

            expect(response.status, pointer).toBe(422)
            expect(await response.json()).toMatchObject({
                code: 'validation.failed',
                errors: [{ pointer }]
            })
        }

        expect(await store.findRelease({ orgId: org }, project, 'web', 'v3.0.0')).toBeUndefined()
    })

    it('keeps the changes and build link it is sent, and no email address', async () => {
        const { token } = await issue()
        const buildUrl = 'https://ci.acme.test/runs/1'
        const changes = [
            {
                message: 'Fix the cart <jane@acme.test>\n\nbody',
                sha: 'A1B2C3D',
                pr: 12,
                by: 'jane@acme.test'
            },
            { sha: 'e4f5a6b', author: { name: 'Ann', login: 'ann' } }
        ]
        const response = await announce(token, { tag: 'v3.0.0', buildUrl, changes })

        expect(response.status).toBe(201)

        const answer = (await response.json()) as Record<string, unknown>

        expect(answer).toMatchObject({
            release: { buildUrl, changesCount: 2 },
            warnings: [{ field: 'changes' }, { field: 'changes' }]
        })

        const kept = await store.findRelease({ orgId: org }, project, 'web', 'v3.0.0')

        expect(kept?.changes).toMatchObject([
            { message: 'Fix the cart', sha: 'a1b2c3d', prNumber: 12 },
            { message: '', sha: 'e4f5a6b', authorLogin: 'ann' }
        ])
        expect(JSON.stringify([answer, kept])).not.toContain('jane@acme.test')
        // Left out, they stay. `[]` clears the list, which is another build; the link stays with its commit.
        expect(await (await announce(token, { tag: 'v3.0.0' })).json()).toMatchObject({
            outcome: 'unchanged',
            release: { buildUrl, changesCount: 2 }
        })
        expect(
            await (await announce(token, { tag: 'v3.0.0', changes: [], buildUrl: null })).json()
        ).toMatchObject({ outcome: 'reannounced', release: { buildUrl, changesCount: 0 } })
    })

    it('refuses changes of the wrong shape and a build link it cannot keep', async () => {
        const { token } = await issue()
        const cases: Array<[unknown, string]> = [
            ['fix', '/changes'],
            [['fix'], '/changes/0'],
            [[{ message: 7 }], '/changes/0/message'],
            [[{ author: 'Ann' }], '/changes/0/author'],
            [[{ pr: '12' }], '/changes/0/pr'],
            [[{ issues: 'WEB-1' }], '/changes/0/issues'],
            [Array.from({ length: 5001 }, () => ({})), '/changes']
        ]

        for (const [changes, pointer] of cases) {
            const response = await announce(token, { tag: 'v3.0.0', changes })

            expect(response.status, pointer).toBe(422)
            expect(await response.json()).toMatchObject({
                code: 'validation.failed',
                errors: [{ pointer }]
            })
        }

        for (const buildUrl of ['http://ci.acme.test/1', 'https://jane:hunter2@ci.acme.test/1']) {
            const response = await announce(token, { tag: 'v3.0.0', buildUrl })
            const answer = await response.json()

            expect([response.status, answer]).toMatchObject([422, { code: 'release.invalid_url' }])
            expect(JSON.stringify(answer)).not.toContain('hunter2')
        }

        expect(await store.findRelease({ orgId: org }, project, 'web', 'v3.0.0')).toBeUndefined()
    })

    it('refuses a body of the wrong shape, with a pointer to each problem', async () => {
        const { token } = await issue()
        const response = await announce(token, { status: 'shipped', attempt: '2', fields: [] })

        expect(response.status).toBe(422)
        const problem = (await response.json()) as { code: string; errors: Array<{ pointer: string }> }
        expect(problem.code).toBe('validation.failed')
        expect(problem.errors.map((issue) => issue.pointer).sort()).toEqual([
            '/attempt',
            '/fields',
            '/status',
            '/tag'
        ])
        expect((await announce(token, '{not json')).status).toBe(422)
    })

    it('says to publish first when the project has no published configuration', async () => {
        const { token } = await issue(unpublished)
        const response = await announce(token, { tag: 'v1.0.0' }, 'draft')

        expect(response.status).toBe(409)
        expect(await response.json()).toMatchObject({
            code: 'project.not_published',
            hint: 'Publish the project configuration in Grant, then announce again.'
        })
    })

    it('checks the token before the body, and keeps it to its own project and scope', async () => {
        const { token } = await issue()

        expect((await announce(undefined, '{not json')).status).toBe(401)
        expect((await announce('grant_ci_nope', '{not json')).status).toBe(401)
        expect((await announce(token, { tag: 'v1.0.0' }, 'draft')).status).toBe(404)

        const scoped = await issue(project, ['action.run'])
        const response = await announce(scoped.token, '{not json')

        expect(response.status).toBe(403)
        expect(await response.json()).toMatchObject({ code: 'auth.forbidden', permission: 'release.create' })
    })

    it('limits each token to its rate, and answers when to try again', async () => {
        const limited = build(rateLimit({ max: 2, windowMs: 60_000, clock }))
        const { token } = await issue()
        const other = await issue()

        for (const tag of ['v1.0.0', 'v1.0.1']) {
            expect((await announce(token, { tag }, 'web', limited)).status).toBe(201)
        }

        const refused = await announce(token, { tag: 'v1.0.2' }, 'web', limited)

        expect(refused.status).toBe(429)
        expect(refused.headers.get('retry-after')).toBe('60')
        expect(await refused.json()).toMatchObject({
            code: 'rate_limited',
            detail: expect.stringContaining('more than 2 releases in a minute')
        })
        expect((await announce(other.token, { tag: 'v1.0.2' }, 'web', limited)).status).toBe(201)

        // The answer states the window in force, and when to come back.
        const hourly = build(rateLimit({ max: 1, windowMs: 3_600_000, clock }))
        await announce(token, { tag: 'v1.0.3' }, 'web', hourly)
        const later = await announce(token, { tag: 'v1.0.4' }, 'web', hourly)

        expect(later.headers.get('retry-after')).toBe('3600')
        expect(await later.json()).toMatchObject({
            detail: 'This token announced more than 1 releases in 60 minutes. Wait 60 minutes, then try again.'
        })
    })

    it('reads a configuration published at another schemaVersion, and says when it cannot', async () => {
        const { token } = await issue()
        const at = (
            schemaVersion: number,
            documentVersion: number,
            change = (document: Stored) => document
        ) =>
            build(undefined, async (id) => {
                const row = await store.getPublished(id)

                return (
                    row && {
                        ...row,
                        schemaVersion,
                        document: change({
                            ...(structuredClone(row.document) as Stored),
                            schemaVersion: documentVersion
                        })
                    }
                )
            })

        // Stored under another version, readable once migrated: read the way publish would.
        expect((await announce(token, { tag: 'v5.0.0' }, 'web', at(0, SCHEMA_VERSION))).status).toBe(201)

        // Stored at this version by an older build, without a default added since: read, not cast.
        const older = at(SCHEMA_VERSION, SCHEMA_VERSION, (document) => {
            const [web] = document.releaseTypes

            if (web) {
                delete web.detection.sources[0]?.conclusion
                delete web.lifecycle
            }

            return document
        })
        expect((await announce(token, { tag: 'v5.0.2' }, 'web', older)).status).toBe(201)

        const newer = await announce(token, { tag: 'v5.0.1' }, 'web', at(99, 99))

        expect(newer.status).toBe(409)
        const unreadable = (await newer.json()) as Record<string, string>
        expect(unreadable).toMatchObject({
            code: 'config.unreadable',
            detail: expect.stringContaining('newer than this server supports'),
            words: { id: 'config.unreadable.published', params: { project: 'web' } }
        })
        expect(untold(unreadable)).toEqual([])
    })

    it('takes an announce from the grant CLI, end to end', async () => {
        const { token } = await issue()
        const lines: string[] = []
        const code = await runCli(
            ['release', 'announce', '--tag', 'v3.0.0', '--status', 'building', '--field', 'image=web:3.0.0'],
            { GRANT_URL: BASE, GRANT_TOKEN: token, GRANT_PROJECT: 'web' },
            {
                out: (line) => lines.push(line),
                err: (line) => lines.push(line),
                // The CLI's HTTP goes straight into the app instead of the network.
                fetch: async (url, init) => app.request(url, init)
            },
            '0.0.0'
        )

        expect({ code, lines }).toEqual({ code: 0, lines: ['Grant announced v3.0.0 (web 3.0.0, building).'] })
        expect(await store.findRelease({ orgId: org }, project, 'web', 'v3.0.0')).toMatchObject({
            status: 'building',
            fields: { image: 'web:3.0.0' }
        })
    })

    it('refuses a body over the limit', async () => {
        const { token } = await issue()
        const response = await announce(token, { tag: 'v1.0.0', padding: 'x'.repeat(ANNOUNCE_BODY_LIMIT) })

        expect(response.status).toBe(413)
        expect(await response.json()).toMatchObject({ code: 'request.too_large' })
    })
})
