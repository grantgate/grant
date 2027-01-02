// SPDX-License-Identifier: Apache-2.0
// Importing an export as a new project over HTTP (03 §21.3, 09 D-09.28): the real SQLite store and checks,
// with Better Auth replaced by a fake whose session is whatever the session cookie names.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCHEMA_VERSION } from '@grantgate/config-model'
import { uuidv7Generator } from '@grantgate/core'
import { openSqlite, type Store } from '@grantgate/db'
import { untold } from '@grantgate/words/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fakeAuth, type Person, seatMember } from './auth.fixtures.ts'
import { createDescribedApp as createApp } from './openapi.fixtures.ts'

const BASE = 'https://grant.test'
/** A JSON answer, read loosely: the tests say which fields they expect. */
const json = async (response: Response) => (await response.json()) as Record<string, any>
let now = new Date('2026-12-10T10:00:00Z')
const clock = { now: () => now }
const ids = uuidv7Generator(clock)

/** An export of a project that ships with GitHub to a protected production, run by the people chosen. */
function exported(change: (envelope: Record<string, any>) => void = () => {}) {
    const envelope: Record<string, any> = {
        kind: 'grant.template',
        exportVersion: 1,
        grantVersion: '0.1.0',
        metadata: { id: 'web-app', name: 'Web app', version: '1.0.0', description: 'Ship a web app.' },
        placeholders: {
            CONNECTION_GITHUB: { type: 'connection', capability: 'executor', connectorKind: 'github' },
            REPO: { type: 'value', description: 'Repository', example: 'acme/app' },
            RUNNERS: { type: 'value', format: 'email', multiple: true, optional: true }
        },
        secrets: [{ name: 'DEPLOY_TOKEN', description: 'Token of the deploy hook' }],
        document: {
            schemaVersion: SCHEMA_VERSION,
            project: { slug: 'template', name: 'Template' },
            sources: [{ id: 'repo', connection: '${CONNECTION_GITHUB}', kind: 'github', repo: '${REPO}' }],
            environments: [{ id: 'production', name: 'Production', protected: true }],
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
                    id: 'deploy',
                    label: 'Deploy',
                    style: 'danger',
                    availability: { releaseTypes: ['web'], environments: ['production'] },
                    executor: {
                        connection: '${CONNECTION_GITHUB}',
                        kind: 'github.workflow_dispatch',
                        config: { workflow: 'deploy.yml' }
                    },
                    guards: { run: { roles: ['deployer'], users: ['${RUNNERS}'] } }
                }
            ]
        }
    }

    change(envelope)
    return envelope
}

describe('importing a project over HTTP', () => {
    let dir: string
    let store: Store
    let app: ReturnType<typeof createApp>
    let people: Map<string, Person>
    let created: string[]
    const org = ids.next()

    const person = (role: string) => {
        const id = ids.next()

        people.set(id, { id, active: org, roles: { [org]: role } })
        // Creating a project takes a membership in the database, not only in the session.
        const memberId = ids.next()
        seatMember(store, { id: memberId, userId: id, organizationId: org, role })
        return { id, memberId, headers: { cookie: `__Host-grant_session=${id}`, origin: BASE } }
    }

    beforeEach(() => {
        now = new Date('2026-12-10T10:00:00Z')
        dir = mkdtempSync(join(tmpdir(), 'grant-import-'))
        store = openSqlite(join(dir, 'grant.db'))
        people = new Map()
        created = []
        app = build()
    })

    /** The app, with some store methods replaced to reach answers only a failure produces. */
    function build(overrides: Partial<Store> = {}) {
        return createApp({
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
                projects: {
                    store: new Proxy(store, {
                        get: (target, key) =>
                            key in overrides ? overrides[key as keyof Store] : target[key as keyof Store]
                    }),
                    clock,
                    ids,
                    onProjectEvent: (event) => created.push(event.projectId)
                }
            }
        })
    }

    afterEach(async () => {
        await store.close()
        rmSync(dir, { recursive: true, force: true })
    })

    const post = async (path: string, headers: Record<string, string>, body: unknown) => {
        const response = await app.request(`${BASE}/api/v1/projects${path}`, {
            method: 'POST',
            headers: { ...headers, 'content-type': 'application/json' },
            body: typeof body === 'string' ? body : JSON.stringify(body)
        })
        // Whatever is refused with words is told nothing its English does not say.
        if (response.status >= 400) {
            const told = (await response.clone().json()) as Parameters<typeof untold>[0]

            if (told.words) expect([told.words, untold(told)]).toEqual([told.words, []])
        }

        return response
    }
    const importing = (overrides: Record<string, unknown> = {}) => ({
        envelope: exported(),
        project: { slug: 'shop', name: 'Shop' },
        bindings: { REPO: 'acme/shop', RUNNERS: ['a@acme.test', 'b@acme.test'] },
        reviewedRisks: true,
        ...overrides
    })

    it('checks an export: its placeholders, secrets, and what it would run', async () => {
        const owner = person('owner')
        const response = await post('/import/check', owner.headers, { envelope: exported() })

        expect(response.status).toBe(200)
        const body = await json(response)
        expect(body).toMatchObject({
            kind: 'grant.template',
            metadata: { id: 'web-app', name: 'Web app' },
            project: { slug: 'template', name: 'Template' },
            secrets: [{ name: 'DEPLOY_TOKEN', description: 'Token of the deploy hook' }],
            errors: [],
            // What publishing would warn of too: it has no channel yet.
            // Said again at its place in the export, with what names it.
            warnings: [{ code: 'CFG-711', path: 'document.project.defaultChannel', words: { id: 'CFG-711' } }]
        })
        expect(body.placeholders).toEqual([
            {
                name: 'CONNECTION_GITHUB',
                type: 'connection',
                capability: 'executor',
                connectorKind: 'github',
                description: '',
                uses: ['document.sources[repo].connection', 'document.actions[deploy].executor.connection']
            },
            {
                name: 'REPO',
                type: 'value',
                description: 'Repository',
                example: 'acme/app',
                multiple: false,
                optional: false,
                uses: ['document.sources[repo].repo']
            },
            {
                name: 'RUNNERS',
                type: 'value',
                description: '',
                format: 'email',
                multiple: true,
                optional: true,
                uses: ['document.actions[deploy].guards.run.users[0]']
            }
        ])
        expect(body.risks).toMatchObject({
            executors: [
                {
                    action: 'deploy',
                    kind: 'github.workflow_dispatch',
                    target: 'workflow deploy.yml',
                    danger: true
                }
            ],
            unconfirmed: [],
            runners: [{ action: 'deploy', roles: ['deployer'], users: ['${RUNNERS}'] }]
        })
        expect(created).toEqual([])
    })

    it('shows what is wrong with an export, without importing anything', async () => {
        const owner = person('owner')
        const body = await json(
            await post('/import/check', owner.headers, {
                envelope: exported((envelope) => {
                    envelope.document.actions[0].label = '${REPO}'
                })
            })
        )

        expect(body.errors).toMatchObject([{ code: 'CFG-605', path: 'document.actions[deploy].label' }])
        expect(body.risks).not.toBeNull()

        // Everything publishing would check, but the placeholders still to bind (04 §17.2 step 2).
        const unconfirmed = await json(
            await post('/import/check', owner.headers, {
                envelope: exported((envelope) => {
                    envelope.document.actions[0].guards.confirm = 'none'
                })
            })
        )
        expect(unconfirmed.errors).toMatchObject([
            { code: 'CFG-602', path: 'document.actions[deploy].guards.confirm' }
        ])
        expect(unconfirmed.errors.some((issue: { code: string }) => issue.code === 'CFG-604')).toBe(false)

        const notOne = await json(await post('/import/check', owner.headers, { envelope: { kind: 'x' } }))
        expect(notOne.errors.length).toBeGreaterThan(0)
        expect(notOne.risks).toBeNull()
    })

    it('makes nothing for someone removed while their request ran', async () => {
        const admin = person('admin')
        // Gone from the database after the request was checked: the fake auth still knows them.
        await store.authDatabase.memberWrites(store.authDatabase.db).remove(admin.memberId, now)

        const late = await post('/import', admin.headers, importing())

        expect([late.status, (await json(late)).code]).toEqual([403, 'auth.no_organization'])
        expect(await store.findProject(org, 'shop')).toBeUndefined()
        // biome-ignore lint/suspicious/noExplicitAny: Store exposes the dialect-specific auth database as unknown.
        const sqlite = (store.authDatabase.db as any).$client
        expect(sqlite.prepare('SELECT count(*) AS n FROM config_revision').get()).toEqual({ n: 0 })
        expect(created).toEqual([])
    })

    it('creates the project and its draft with the values chosen, leaving connections to bind', async () => {
        const owner = person('owner')
        const response = await post('/import', owner.headers, importing())

        expect(response.status).toBe(201)
        const body = await json(response)
        expect(body.project).toMatchObject({ slug: 'shop', name: 'Shop' })
        expect(body.unboundConnections).toEqual(['CONNECTION_GITHUB'])
        expect(body.secrets).toEqual(['DEPLOY_TOKEN'])
        expect(response.headers.get('etag')).toBe(`"${body.draft.id}.1"`)
        expect(body.draft.document.project).toEqual({ slug: 'shop', name: 'Shop' })
        expect(body.draft.document.sources[0]).toMatchObject({
            repo: 'acme/shop',
            connection: '${CONNECTION_GITHUB}'
        })
        expect(body.draft.document.actions[0].guards.run.users).toEqual(['a@acme.test', 'b@acme.test'])
        expect(created).toEqual([body.project.id])
        const writtenBy = {
            editors: [owner.id],
            savedAt: '2026-12-10T10:00:00.000Z',
            savedBy: { id: owner.id, name: 'A' },
            submittedAt: null,
            submittedBy: null
        }
        expect(body.draft).toMatchObject(writtenBy)

        // It is a draft like any other: never published by importing it.
        const draft = await app.request(`${BASE}/api/v1/projects/shop/config/draft`, {
            headers: owner.headers
        })
        expect(draft.status).toBe(200)
        // Read back, it says the same as the import did, with the name the account row has.
        expect(await json(draft)).toMatchObject({
            ...writtenBy,
            status: 'draft',
            savedBy: { id: owner.id, name: 'owner' }
        })
        expect(
            (await app.request(`${BASE}/api/v1/projects/shop/config`, { headers: owner.headers })).status
        ).toBe(404)
    })

    it('imports only after the risks were reviewed, and every placeholder that needs one has a value', async () => {
        const owner = person('owner')

        const unreviewed = await post('/import', owner.headers, importing({ reviewedRisks: undefined }))
        expect(unreviewed.status).toBe(422)
        expect(await unreviewed.json()).toMatchObject({
            code: 'import.risks_not_reviewed',
            words: { id: 'import.risks_not_reviewed' },
            risks: { executors: [{ action: 'deploy' }] }
        })

        const unbound = await post('/import', owner.headers, importing({ bindings: {} }))
        expect(unbound.status).toBe(422)
        expect(await unbound.json()).toMatchObject({
            code: 'import.unbound',
            words: { id: 'import.unbound' },
            errors: [{ code: 'CFG-604', path: 'placeholders.REPO' }]
        })

        const wrong = await post('/import', owner.headers, importing({ bindings: { REPO: 'not a repo' } }))
        expect(wrong.status).toBe(422)
        expect(await wrong.json()).toMatchObject({
            code: 'import.invalid',
            words: { id: 'import.invalid.placement' },
            errors: [{ path: 'document.sources[repo].repo' }]
        })

        const broken = await post(
            '/import',
            owner.headers,
            importing({
                envelope: exported((envelope) => {
                    envelope.document.actions[0].label = '${REPO}'
                })
            })
        )
        expect(broken.status).toBe(422)
        expect(await broken.json()).toMatchObject({
            code: 'import.invalid',
            words: { id: 'import.invalid.file' },
            errors: [{ code: 'CFG-605' }]
        })
        expect(created).toEqual([])
    })

    // A finding about the document is copied to its place in the export, with what names its sentence.
    it('names what is wrong with the structure of the document it previews', async () => {
        const envelope = exported((file) => {
            file.document.project.colour = 'red'
        })
        const preview = await post('/import/check', person('owner').headers, { envelope })

        expect((await json(preview)).errors).toContainEqual(
            expect.objectContaining({
                path: 'document.project.colour',
                words: { id: 'CFG-101', params: { key: 'colour' } }
            })
        )
    })

    // The finding is said again at its place in the export: what names its sentence goes with it.
    it('names what a chosen value breaks in the document', async () => {
        const repo = `${'a'.repeat(300)}/shop`
        const bindings = { REPO: repo, RUNNERS: ['a@acme.test'] }
        const answer = await post('/import', person('owner').headers, importing({ bindings }))

        expect(answer.status).toBe(422)
        expect((await json(answer)).errors).toMatchObject([
            {
                code: 'CFG-113',
                path: 'document.sources[repo].repo',
                words: { id: 'CFG-113.characters', params: { max: 255 } }
            }
        ])
    })

    it('refuses a slug the organization has, and a body too large', async () => {
        const owner = person('owner')

        expect((await post('/import', owner.headers, importing())).status).toBe(201)
        const again = await post('/import', owner.headers, importing())
        expect(again.status).toBe(409)
        expect(await again.json()).toMatchObject({
            code: 'project.slug_taken',
            words: { id: 'project.slug_taken.import', params: { slug: 'shop' } }
        })

        const huge = await post(
            '/import/check',
            owner.headers,
            `{"envelope": {"x": "${'a'.repeat(4200 * 1024)}"}}`
        )
        expect(huge.status).toBe(413)
        expect(await huge.json()).toMatchObject({
            words: { id: 'request.too_large.import', params: { mb: 4 } }
        })

        const malformed = await post('/import', owner.headers, { envelope: exported(), extra: true })
        expect(malformed.status).toBe(422)
        expect(await malformed.json()).toMatchObject({
            code: 'validation.failed',
            words: { id: 'validation.failed.import_body' }
        })
    })

    it('is for whoever may create projects and write their configuration', async () => {
        const member = person('member')

        for (const path of ['/import/check', '/import']) {
            const refused = await post(path, member.headers, importing())
            expect(refused.status).toBe(403)
            expect(await refused.json()).toMatchObject({
                code: 'auth.forbidden',
                words: { id: 'auth.forbidden.import', params: { permission: 'project.configure' } }
            })
            expect((await post(path, { origin: BASE }, importing())).status).toBe(401)
        }

        expect((await post('/import', person('admin').headers, importing())).status).toBe(201)
    })

    it('reports the normalized document limit in import checks and refuses to create the project', async () => {
        const owner = person('owner')
        const envelope = exported((file) => {
            file.document.variables = Array.from({ length: 64 }, (_, index) => ({
                key: `VAR_${index}`,
                value: 'é'.repeat(2048)
            }))
            const excess = Buffer.byteLength(JSON.stringify(file.document)) - (256 * 1024 - 16)
            file.document.variables[0].value = 'é'.repeat(2048 - Math.ceil(excess / 2))
        })
        const preview = await post('/import/check', owner.headers, { envelope })
        expect(preview.status).toBe(200)
        expect((await json(preview)).errors).toContainEqual(
            expect.objectContaining({ code: 'CFG-407', path: 'document' })
        )
        const created = await post('/import', owner.headers, importing({ envelope }))
        expect(created.status).toBe(422)
        expect((await json(created)).errors).toContainEqual(
            expect.objectContaining({ code: 'CFG-407', path: 'document' })
        )
    })

    it('takes an import with more patterns than a configuration may have, and says so', async () => {
        const owner = person('owner')
        const envelope = exported((file) => {
            const [type] = file.document.releaseTypes

            file.document.releaseTypes = Array.from({ length: 20 }, (_, t) => ({
                ...type,
                id: t === 0 ? 'web' : `web-${t}`,
                matching: {
                    tagPattern: { value: `import-${t}-*` },
                    paths: Array.from({ length: 50 }, (_, p) => `import/${t}/${p}`)
                }
            }))
        })
        const over = expect.objectContaining({ code: 'CFG-409' })

        const preview = await post('/import/check', owner.headers, { envelope })
        expect((await json(preview)).warnings).toContainEqual(over)

        const created = await post('/import', owner.headers, importing({ envelope }))
        expect(created.status).toBe(201)
        // Said of the draft, as publishing it would.
        expect((await json(created)).errors).toContainEqual(over)
    })

    it('warns about a legacy freeze but lets the owner import it as a draft', async () => {
        const owner = person('owner')
        const envelope = exported((file) => {
            file.document.environments[0].policies = {
                freeze: [{ id: 'legacy', cron: '4/3 * * * *', duration: '1h', reason: 'Maintenance' }]
            }
        })
        const preview = await post('/import/check', owner.headers, { envelope })
        expect(preview.status).toBe(200)
        const checked = await json(preview)
        expect(checked.errors).toEqual([])
        expect(checked.warnings).toContainEqual(
            expect.objectContaining({
                code: 'CFG-109',
                path: 'document.environments[production].policies.freeze[legacy].cron'
            })
        )
        expect((await post('/import', owner.headers, importing({ envelope }))).status).toBe(201)
    })

    it('names a character the database cannot store when checking, not when importing', async () => {
        const owner = person('owner')
        const withNull = exported((envelope) => {
            envelope.document.variables = [{ key: 'A', value: 'x\u0000y' }]
        })

        const checked = await json(await post('/import/check', owner.headers, { envelope: withNull }))
        expect(checked.errors).toMatchObject([
            {
                code: 'CFG-103',
                path: 'document.variables[A].value',
                message: expect.stringContaining('U+0000'),
                words: { id: 'CFG-103.unstorable_import' }
            }
        ])
        expect((await post('/import', owner.headers, importing({ envelope: withNull }))).status).toBe(422)
        expect(created).toEqual([])
    })

    it('names no header in what it says of a character in one', async () => {
        const withNull = exported((envelope) => {
            envelope.document.actions[0].executor.config.headers = { 'sk-acme-0123456789': 'x\u0000y' }
        })

        const checked = await json(
            await post('/import/check', person('owner').headers, { envelope: withNull })
        )

        expect(JSON.stringify(checked)).not.toContain('sk-acme')
        expect(checked.errors).toContainEqual(
            expect.objectContaining({
                code: 'CFG-103',
                path: 'document.actions[deploy].executor.config.headers',
                message: expect.stringMatching(/^Header 1 of headers \(a name of 18 characters\): Text has/)
            })
        )
    })

    it('refuses a project name the database cannot store, at its path', async () => {
        const refused = await post(
            '/import',
            person('owner').headers,
            importing({ project: { slug: 'shop', name: 'Shop \ud800' } })
        )

        expect(refused.status).toBe(422)
        expect(await json(refused)).toMatchObject({
            code: 'import.invalid',
            errors: [{ code: 'CFG-103', path: 'document.project.name' }]
        })
        expect(created).toEqual([])
    })

    it('says what a slug and a name may be, at their fields', async () => {
        const owner = person('owner')
        const refused = await post(
            '/import',
            owner.headers,
            importing({ project: { slug: 'My App', name: 'Shop' } })
        )

        expect(refused.status).toBe(422)
        expect(await json(refused)).toMatchObject({
            code: 'validation.failed',
            detail: expect.stringContaining('The slug is lowercase letters, digits and dashes'),
            words: { id: 'validation.failed.import_project' },
            errors: [{ path: 'project.slug' }]
        })
    })

    const URL_ = 'https://chat.googleapis.com/v1/spaces/A/messages?key=k-31&token=t-31'
    /** The export with one channel, its connection left to choose. */
    const posting = (target: string, mode?: 'webhook') =>
        exported((changed) => {
            changed.placeholders.CHAT = { type: 'connection', capability: 'notifier' }
            changed.document.channels = [
                { id: 'chat', kind: 'google_chat', connection: '${CHAT}', target, ...(mode && { mode }) }
            ]
        })

    it.each([
        ['a URL', URL_, undefined, 'CFG-611.url'],
        ['a URL to a webhook channel', URL_, 'webhook', 'CFG-611.url_webhook'],
        ['a token alone', 'AbC-t-31', 'webhook', 'CFG-611.secret'],
        ['a token alone as a space', 'AbC-t-31', undefined, 'CFG-611.space']
    ] as const)(
        'refuses %s written as a channel’s target, checking and importing',
        async (_, target, mode, id) => {
            const owner = person('owner')
            const envelope = posting(target, mode)

            const checked = await json(await post('/import/check', owner.headers, { envelope }))
            const refused = await post('/import', owner.headers, importing({ envelope }))

            const errors = [{ code: 'CFG-611', path: 'document.channels[chat].target', words: { id } }]
            expect(checked.errors).toMatchObject(errors)
            expect(refused.status).toBe(422)
            const body = await json(refused)
            expect(body).toMatchObject({ code: 'import.invalid', errors })
            expect(JSON.stringify([checked, body])).not.toMatch(/k-31|t-31/)
            expect(created).toEqual([])
        }
    )

    it.each([
        ['a space written with a blank', posting('spaces/AAAA '), {}],
        ['a secret’s name written with a blank', posting(' RELEASE_HOOK_URL', 'webhook'), {}],
        ['a space bound with a blank', posting('${SPACE}'), { SPACE: ' spaces/AAAA ' }]
    ])('takes %s, checking and importing alike', async (_, envelope, values) => {
        const owner = person('owner')
        if ('SPACE' in values) envelope.placeholders.SPACE = { type: 'value' }
        const bindings = { REPO: 'acme/shop', RUNNERS: ['a@acme.test'], ...values }

        const checked = await json(await post('/import/check', owner.headers, { envelope }))
        const made = await post('/import', owner.headers, importing({ envelope, bindings }))

        expect(checked.errors).toEqual([])
        expect(made.status).toBe(201)
    })

    it.each([
        ['a URL', URL_],
        ['an encoded URL', encodeURIComponent(URL_)],
        ['a token alone', 'AbC-t-31']
    ])('refuses %s given for the placeholder of an app channel’s space', async (_, value) => {
        const envelope = posting('${SPACE}')
        envelope.placeholders.SPACE = { type: 'value' }
        const bindings = { REPO: 'acme/shop', RUNNERS: ['a@acme.test'], SPACE: value }

        const refused = await post('/import', person('owner').headers, importing({ envelope, bindings }))

        expect(refused.status).toBe(422)
        const body = await json(refused)
        expect(body).toMatchObject({
            code: 'import.invalid',
            errors: [{ code: 'CFG-611', path: 'document.channels[chat].target' }]
        })
        expect(JSON.stringify(body)).not.toMatch(/k-31|t-31/)
        expect(created).toEqual([])
    })

    it('shows nothing of a URL that the file itself gives as the default of a space', async () => {
        const envelope = posting('${SPACE}')
        envelope.placeholders.SPACE = { type: 'value', default: URL_, example: URL_ }

        const checked = await json(await post('/import/check', person('owner').headers, { envelope }))

        expect(checked.errors).toMatchObject([{ code: 'CFG-611', path: 'placeholders.SPACE' }])
        expect(JSON.stringify(checked)).not.toMatch(/k-31|t-31/)
    })

    it('refuses a value for a connection placeholder', async () => {
        const owner = person('owner')
        const refused = await post(
            '/import',
            owner.headers,
            importing({
                bindings: { REPO: 'acme/shop', CONNECTION_GITHUB: '0193f2c4-0000-7000-8000-00000000c0de' }
            })
        )

        // A value given that does not fit is said as such, not as a value missing.
        expect(await json(refused)).toMatchObject({
            code: 'import.invalid',
            title: 'The values chosen do not fit',
            words: { id: 'import.invalid.values' },
            errors: [{ code: 'CFG-608', path: 'placeholders.CONNECTION_GITHUB' }]
        })
    })

    it('refuses a connection bound where it cannot serve, as publishing would', async () => {
        const connection = ids.next()
        await store.createConnection({
            id: connection,
            orgId: org,
            kind: 'github',
            name: 'Hub',
            config: {},
            connectorVersion: '0.0.0',
            createdBy: 'u-1',
            now: clock.now(),
            secrets: []
        })
        // The placeholder of the executor, used by a chat channel too.
        const envelope = exported((changed) => {
            const channel = { id: 'chat', kind: 'google_chat', target: 'spaces/AAAA' }
            changed.document.channels = [{ ...channel, connection: '${CONNECTION_GITHUB}' }]
        })
        const bindings = { REPO: 'acme/shop', CONNECTION_GITHUB: connection }

        const refused = await post('/import', person('owner').headers, importing({ envelope, bindings }))

        expect(await json(refused)).toMatchObject({
            code: 'import.invalid',
            errors: [
                {
                    code: 'CFG-201',
                    path: 'document.channels[chat].connection',
                    words: { id: 'CFG-201.unusable' }
                }
            ]
        })
        expect(created).toEqual([])
    })

    // A project being created is in no list, so only a connection open to every project can be bound.
    it('refuses to bind a connection that only some projects may use, and only warns of one named', async () => {
        const connection = ids.next()
        await store.createConnection({
            id: connection,
            orgId: org,
            kind: 'github',
            name: 'Hub',
            config: {},
            connectorVersion: '0.0.0',
            createdBy: 'u-1',
            now: clock.now(),
            secrets: [],
            projectIds: [ids.next()]
        })
        const owner = person('owner')
        const bindings = { REPO: 'acme/shop', CONNECTION_GITHUB: connection }

        const refused = await post('/import', owner.headers, importing({ bindings }))

        expect(await json(refused)).toMatchObject({
            code: 'import.invalid',
            errors: [
                {
                    code: 'CFG-608',
                    path: 'placeholders.CONNECTION_GITHUB',
                    message: expect.stringContaining('`Hub` is for some projects only')
                }
            ]
        })
        expect(created).toEqual([])

        // Named in the file itself, it is moved as it is, and publishing says it.
        const envelope = exported((changed) => {
            changed.document.sources[0].connection = connection
        })
        const checked = await json(await post('/import/check', owner.headers, { envelope }))

        expect(checked.errors).toEqual([])
        expect(checked.warnings).toContainEqual(
            expect.objectContaining({ code: 'CFG-215', path: 'document.sources[repo].connection' })
        )
    })

    it('announces a project only once it was created with its draft', async () => {
        app = build({
            createProject: async () => {
                throw new Error('the draft could not be written')
            }
        })

        expect((await post('/import', person('owner').headers, importing())).status).toBe(500)
        expect(created).toEqual([])
    })

    it('answers an export far over the document limit quickly, without walking all of it', async () => {
        const owner = person('owner')
        let wide = `[${Array(1_800_000).fill('0').join(',')}]`

        for (let level = 0; level < 30; level++) {
            wide = `{"a":${wide}}`
        }

        const envelope = JSON.stringify(exported()).replace('"document":{', `"document":{"wrap":${wide},`)
        const response = await post('/import/check', owner.headers, `{"envelope":${envelope}}`)

        expect(response.status).toBe(200)
        expect((await json(response)).errors).toMatchObject([{ code: 'CFG-407', path: 'document' }])
    })

    it('takes at most one binding per placeholder an export may declare', async () => {
        const bindings = Object.fromEntries(Array.from({ length: 101 }, (_, at) => [`X${at}`, null]))
        const refused = await post('/import', person('owner').headers, importing({ bindings }))

        expect(refused.status).toBe(422)
        expect(await json(refused)).toMatchObject({
            code: 'validation.failed',
            errors: [{ path: 'bindings' }]
        })
    })

    it('takes 15 checks of an export a minute from a person, and says when to send more', async () => {
        const owner = person('owner')
        const check = (who: { headers: Record<string, string> }) =>
            post('/import/check', who.headers, { envelope: exported() })
        for (let sent = 0; sent < 15; sent++) expect((await check(owner)).status).toBe(200)

        const over = await check(owner)

        expect(over.status).toBe(429)
        expect(over.headers.get('retry-after')).toBe('60')
        expect(await json(over)).toMatchObject({
            code: 'rate_limited',
            detail: expect.stringContaining('15 calls a minute')
        })
        // Counted for each person, and for a minute.
        expect((await check(person('owner'))).status).toBe(200)
        now = new Date(now.getTime() + 60_000)
        expect((await check(owner)).status).toBe(200)
    })

    it('refuses whoever may not import before reading the body', async () => {
        const huge = `{"envelope": {"x": "${'a'.repeat(4200 * 1024)}"}}`

        expect((await post('/import/check', { origin: BASE }, huge)).status).toBe(401)
        expect((await post('/import', person('member').headers, huge)).status).toBe(403)
        expect((await post('/import/check', person('owner').headers, huge)).status).toBe(413)
    })

    it('says in words when what was pasted is no export at all', async () => {
        const checked = await post('/import/check', person('owner').headers, { envelope: [] })

        expect(checked.status).toBe(200)
        expect((await json(checked)).errors).toMatchObject([
            { code: 'CFG-100', message: 'An export must be a JSON object' }
        ])
    })

    it('counts bindings before reading any, and answers a huge body with one issue', async () => {
        const bindings = Object.fromEntries(Array.from({ length: 200_000 }, (_, at) => [`X${at}`, 0]))
        const refused = await post('/import', person('owner').headers, importing({ bindings }))

        expect(refused.status).toBe(422)
        expect((await json(refused)).errors).toHaveLength(1)
    })

    it('checks the bound document itself, however close the envelope is to its limit', async () => {
        // An envelope just under 128 KB, which grows past it once its defaults are filled in.
        const placeholders = Object.fromEntries(
            Array.from({ length: 95 }, (_, at) => [
                `SPARE_${at}`,
                { type: 'value', description: 'd'.repeat(300), example: 'x'.repeat(1000) }
            ])
        )
        const envelope = exported((envelope) => {
            Object.assign(envelope.placeholders, placeholders)
        })
        const refused = await post(
            '/import',
            person('owner').headers,
            importing({ envelope, bindings: { REPO: 'not a repo at all !!' } })
        )

        expect(refused.status).toBe(422)
        expect(await json(refused)).toMatchObject({
            code: 'import.invalid',
            errors: [{ path: 'document.sources[repo].repo' }]
        })
        expect(created).toEqual([])
    })

    it('refuses a reserved key among the bindings', async () => {
        const body = JSON.stringify(importing()).replace('"bindings":{', '"bindings":{"__proto__":"x",')
        const refused = await post('/import', person('owner').headers, body)

        expect(refused.status).toBe(422)
        expect(await json(refused)).toMatchObject({
            code: 'validation.failed',
            errors: [{ path: 'bindings' }]
        })
    })
})
