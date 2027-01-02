// SPDX-License-Identifier: Apache-2.0
// Exporting a project over HTTP (03 §21, 09 D-09.30): the real SQLite store and checks, with Better Auth
// replaced by a fake whose session is whatever the session cookie names. What it hands out imports back.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
import { fakeAuth, type Person } from './auth.fixtures.ts'
import { createDescribedApp as createApp } from './openapi.fixtures.ts'
import { EXPORT_BODY_LIMIT } from './project-export.ts'

const BASE = 'https://grant.test'
/** A JSON answer, read loosely: the tests say which fields they expect. */
const json = async (response: Response) => (await response.json()) as Record<string, any>
let now = new Date('2026-12-10T10:00:00Z')
const clock = { now: () => now }
const ids = uuidv7Generator(clock)
const GITHUB = ids.next()

/** A project that ships with GitHub, run by two people, with a variable and a secret. */
const shop = {
    schemaVersion: SCHEMA_VERSION,
    project: { slug: 'shop', name: 'Shop' },
    sources: [{ id: 'repo', connection: GITHUB, kind: 'github', repo: 'acme/shop' }],
    environments: [{ id: 'production', name: 'Production' }],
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
            availability: { releaseTypes: ['web'], environments: ['production'] },
            executor: {
                connection: GITHUB,
                kind: 'github.workflow_dispatch',
                config: { workflow: 'deploy.yml' }
            },
            guards: { run: { roles: ['deployer'], users: ['ann@acme.test'], groups: [] } }
        }
    ],
    variables: [{ key: 'REGION', value: 'ap-southeast-1' }],
    secrets: [{ name: 'DEPLOY_TOKEN', description: 'Token of the deploy hook' }]
}

describe('exporting a project over HTTP', () => {
    let dir: string
    let store: Store
    let app: ReturnType<typeof createApp>
    let people: Map<string, Person>
    const org = ids.next()

    const person = (role: string) => {
        const id = ids.next()

        people.set(id, { id, active: org, roles: { [org]: role } })
        return { cookie: `__Host-grant_session=${id}`, origin: BASE }
    }

    beforeEach(() => {
        now = new Date('2026-12-10T10:00:00Z')
        dir = mkdtempSync(join(tmpdir(), 'grant-export-'))
        store = openSqlite(join(dir, 'grant.db'))
        people = new Map()
        app = createApp({
            version: '0.1.0',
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
                projects: { store, clock, ids }
            }
        })
    })

    afterEach(async () => {
        await store.close()
        rmSync(dir, { recursive: true, force: true })
    })

    /**
     * The project, its document published as publish writes it. Straight to the store: the connection is
     * one this organization would have, which publishing over HTTP cannot know of until connections exist.
     */
    async function published(document: unknown = shop, stored?: unknown) {
        const { config } = parseConfig(document)
        const draft = ids.next()

        // A published usage needs its connection (.plan/10 D-10.31).
        if (!(await store.getConnection({ orgId: org }, GITHUB))) {
            await store.createConnection({
                id: GITHUB,
                orgId: org,
                kind: 'github',
                name: 'GitHub',
                config: {},
                connectorVersion: '0.0.0',
                createdBy: ids.next(),
                now,
                secrets: []
            })
        }

        if (!config) {
            throw new Error('The test document does not parse')
        }

        await store.createProject({
            id: ids.next(),
            orgId: org,
            slug: 'shop',
            name: 'Shop',
            now,
            draft: { id: draft, document, schemaVersion: SCHEMA_VERSION, authorId: 'u-1' }
        })
        await store.publish({
            id: draft,
            expectedStatus: 'draft',
            expectedVersion: 1,
            // What was stored, when a test needs a document this version of Grant cannot read.
            document: stored ?? config,
            documentHash: await documentHash(config),
            schemaVersion: SCHEMA_VERSION,
            changeSummary: summarizeChanges(diffConfig({}, config), undefined, config),
            projections: projectConfig(config),
            project: { slug: 'shop', name: 'Shop', icon: null, color: null, description: null },
            publishedBy: 'u-1',
            now
        })
    }

    const exporting = async (headers: Record<string, string>, body: unknown = {}, project = 'shop') => {
        const response = await app.request(`${BASE}/api/v1/projects/${project}/export`, {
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

    it('hands out the published configuration with its connections left to choose, which imports back', async () => {
        await published()
        const admin = person('admin')
        const response = await exporting(admin, { choices: { users: true, variables: ['REGION'] } })
        const envelope = await json(response)

        expect(response.status).toBe(200)
        expect(response.headers.get('x-grant-revision')).toBe('1')
        expect(envelope).toMatchObject({
            kind: 'grant.project',
            exportVersion: 1,
            grantVersion: '0.1.0',
            exportedAt: '2026-12-10T10:00:00.000Z',
            placeholders: {
                CONNECTION_GITHUB: { type: 'connection', connectorKind: 'github' },
                RUNNERS_DEPLOY: { type: 'value', format: 'email', multiple: true, optional: true },
                VAR_REGION: { type: 'value' }
            },
            secrets: [{ name: 'DEPLOY_TOKEN', description: 'Token of the deploy hook' }],
            document: { project: { slug: 'shop' }, sources: [{ repo: 'acme/shop' }] }
        })
        expect(JSON.stringify(envelope)).not.toMatch(new RegExp(`${GITHUB}|ann@acme\\.test|ap-southeast-1`))

        // What it hands out is what import takes.
        const check = await json(
            await app.request(`${BASE}/api/v1/projects/import/check`, {
                method: 'POST',
                headers: { ...admin, 'content-type': 'application/json' },
                body: JSON.stringify({ envelope })
            })
        )
        expect(check.errors).toEqual([])
        expect(check.placeholders.map((each: { name: string }) => each.name).sort()).toEqual([
            'CONNECTION_GITHUB',
            'RUNNERS_DEPLOY',
            'VAR_REGION'
        ])
    })

    it('never hands out a URL written as a channel’s target, whatever is chosen', async () => {
        const document = structuredClone(shop) as Record<string, any>
        const url = 'https://chat.googleapis.com/v1/spaces/A/messages?key=k-31&token=t-31'
        document.channels = [{ id: 'team', kind: 'google_chat', connection: GITHUB, target: url }]
        await published(document)

        const response = await exporting(person('admin'), { choices: {} })
        const envelope = await json(response)

        expect(response.status).toBe(200)
        expect(JSON.stringify(envelope)).not.toMatch(/k-31|t-31/)
        expect(envelope.document.channels[0].target).toBe('${CHANNEL_TEAM_TARGET}')
    })

    it('says what a template lacks, as import would', async () => {
        await published()
        const admin = person('admin')
        const bare = await exporting(admin, { kind: 'grant.template' })

        expect(bare.status).toBe(422)
        expect(await json(bare)).toMatchObject({
            code: 'export.invalid',
            words: { id: 'export.invalid.file' },
            errors: [{ code: 'CFG-102', path: 'metadata' }]
        })

        const wrong = await json(
            await exporting(admin, {
                kind: 'grant.template',
                metadata: { id: 'Shop!', name: 'Shop', version: '1', description: 'A shop.' }
            })
        )
        expect(wrong.errors.map((issue: { path: string }) => issue.path).sort()).toEqual([
            'metadata.id',
            'metadata.version'
        ])

        const template = await json(
            await exporting(admin, {
                kind: 'grant.template',
                metadata: { id: 'shop', name: 'Shop', version: '1.0.0', description: 'A shop.' },
                docs: { summary: 'Ship a shop.' }
            })
        )
        // A template carries no one's address, chosen or not.
        expect(template).toMatchObject({
            kind: 'grant.template',
            metadata: { id: 'shop' },
            docs: { summary: 'Ship a shop.' }
        })
        expect(JSON.stringify(template)).not.toContain('ann@acme.test')
    })

    it('answers with the file as import parses it, every default filled in', async () => {
        await published()
        const template = await json(
            await exporting(person('admin'), {
                kind: 'grant.template',
                metadata: {
                    id: 'shop',
                    name: ' Shop ',
                    version: '1.0.0',
                    description: 'A shop.',
                    requires: {}
                }
            })
        )

        expect(template.metadata).toEqual({
            id: 'shop',
            name: 'Shop',
            version: '1.0.0',
            description: 'A shop.',
            tags: [],
            requires: { connectors: [], executorKinds: [] }
        })
        const values = Object.values<Record<string, unknown>>(template.placeholders).filter(
            (declaration) => declaration.type === 'value'
        )
        expect(values.length).toBeGreaterThan(0)
        for (const declaration of values) {
            expect(declaration).toHaveProperty('multiple')
            expect(declaration).toHaveProperty('optional')
        }
    })

    it('keeps a template free of addresses written where no placeholder goes', async () => {
        const document = structuredClone(shop) as Record<string, any>
        // A git remote written the scp way is a host, which a template may keep.
        document.actions[0].mapping = { notify: 'ops@acme.test', origin: 'git@github.com:acme/shop.git' }
        await published(document)
        const admin = person('admin')
        const template = await exporting(admin, {
            kind: 'grant.template',
            metadata: { id: 'shop', name: 'Shop', version: '1.0.0', description: 'A shop.' },
            docs: { readme: 'Questions? Ask ops@acme.test.' }
        })

        expect(template.status).toBe(422)
        // Its docs, written as it is exported, are part of the file too.
        const { errors } = await json(template)

        expect(errors).toMatchObject([
            { code: 'CFG-609', path: 'docs.readme' },
            { code: 'CFG-609', path: 'document.actions[deploy].mapping.notify' }
        ])
        expect(errors.flatMap(untold)).toEqual([])
        expect(errors.map(({ words }: { words: unknown }) => words)).toEqual([
            { id: 'CFG-609', params: { fix: 'without', name: '' } },
            { id: 'CFG-609', params: { fix: 'publish', name: '' } }
        ])
        // A project's own export may keep it: it is theirs to move.
        expect((await exporting(admin)).status).toBe(200)
    })

    it('refuses a choice the published configuration does not have, rather than leave its value in', async () => {
        await published()
        const response = await exporting(person('admin'), {
            choices: { variables: ['REGION', 'AWS_REGION'], repos: ['app'] }
        })
        const body = await json(response)

        expect(response.status).toBe(422)
        expect(body.errors).toEqual([
            {
                pointer: '/choices/variables/1',
                path: 'choices.variables.1',
                code: 'not_found',
                message: 'Revision 1 has no variable AWS_REGION.',
                words: { id: 'not_found.export_variable', params: { number: 1, name: 'AWS_REGION' } }
            },
            {
                pointer: '/choices/repos/0',
                path: 'choices.repos.0',
                code: 'not_found',
                message: 'Revision 1 has no source app.',
                words: { id: 'not_found.export_source', params: { number: 1, name: 'app' } }
            }
        ])
        expect(body.words).toEqual({ id: 'validation.failed.export_choices', params: { number: 1 } })
    })

    it('says how to leave each address out of a template, by where it is', async () => {
        const document = structuredClone(shop) as Record<string, any>
        document.variables = [
            { key: 'OWNER', value: 'ann@acme.test' },
            // One no placeholder could take back: its box is disabled, so it is changed instead.
            { key: 'NOTE', value: 'Owner: ann@acme.test\nBackup: bo@acme.test' }
        ]
        document.actions[0].guards.run.groups = ['release@acme.test']
        // `groups` here is a key like any other, not a team.
        document.actions[0].mapping = { groups: 'ops@acme.test' }
        await published(document)
        const body = await json(
            await exporting(person('admin'), {
                kind: 'grant.template',
                metadata: { id: 'shop', name: 'Shop', version: '1.0.0', description: 'A shop.' }
            })
        )

        expect(
            body.errors.map((issue: { path: string; message: string }) => [issue.path, issue.message])
        ).toEqual([
            [
                'document.actions[deploy].mapping.groups',
                'A template holds no one’s address: write this without one in a draft and publish, or export as a project'
            ],
            [
                'document.actions[deploy].guards.run.groups[0]',
                'A template holds no one’s address: name the group by its team slug, in a draft, and publish'
            ],
            [
                'document.variables[OWNER].value',
                'A template holds no one’s address: leave the value of variable OWNER out (its box on the Export page)'
            ],
            [
                'document.variables[NOTE].value',
                'A template holds no one’s address: change the value of variable NOTE in a draft so it holds no address, and publish'
            ]
        ])
        expect(body.errors.map(({ words }: { words: unknown }) => words)).toEqual(
            [
                ['publish', ''],
                ['group', ''],
                ['variable_out', 'OWNER'],
                ['variable_change', 'NOTE']
            ].map(([fix, name]) => ({ id: 'CFG-609', params: { fix, name } }))
        )
    })

    // The name may be a token pasted where it belongs: a refusal points at the headers and names none.
    it('names no header where one holds an address or a repository left out', async () => {
        const document = structuredClone(shop) as Record<string, any>
        document.actions[0].executor.config.headers = {
            'sk-acme-0123456789': 'ops@acme.test',
            'sk-acme-9876543210': 'https://github.com/acme/shop'
        }
        await published(document)
        const refused = await exporting(person('admin'), {
            kind: 'grant.template',
            choices: { repos: ['repo'] },
            metadata: { id: 'shop', name: 'Shop', version: '1.0.0', description: 'A shop.' }
        })
        const body = await refused.text()

        expect(refused.status).toBe(422)
        expect(body).not.toContain('sk-acme')
        expect(JSON.parse(body).errors).toMatchObject(
            [
                ['CFG-609', 1],
                ['CFG-610', 2]
            ].map(([code, place]) => ({
                code,
                path: 'document.actions[deploy].executor.config.headers',
                message: expect.stringContaining(`Header ${place} of headers (a name of 18 characters): `)
            }))
        )
        expect(JSON.parse(body).errors.flatMap(untold)).toEqual([])
        // In a step's settings a variable can stand where the repository is written.
        expect(JSON.stringify(JSON.parse(body).errors[1].words)).toContain('"fix":"project_var"')
    })

    it('refuses to leave a repository out while it is still named where no placeholder goes', async () => {
        const document = structuredClone(shop) as Record<string, any>
        // The action's own repository, in another case, is replaced; a link to it cannot be.
        document.actions[0].executor.config.repo = 'Acme/Shop'
        document.actions[0].mapping = { link: 'https://github.com/acme/shop/releases' }
        await published(document)
        const body = await json(
            await exporting(person('admin'), {
                kind: 'grant.template',
                choices: { repos: ['repo'] },
                metadata: { id: 'shop', name: 'Shop', version: '1.0.0', description: 'A shop.' },
                // Written as it is exported, and part of the file all the same.
                docs: { readme: 'Clone acme/shop, then follow the steps.' }
            })
        )

        expect(body).toMatchObject({
            status: 422,
            code: 'export.invalid',
            errors: [
                { code: 'CFG-610', path: 'docs.readme' },
                { code: 'CFG-610', path: 'document.actions[deploy].mapping.link' }
            ]
        })
        expect(body.errors[0].message).toContain(
            'Repository acme/shop, chosen to be left out, is still named here'
        )
        expect(body.errors.flatMap(untold)).toEqual([])
        expect(
            body.errors.map(({ words }: { words: { params: { fix: string } } }) => words.params.fix)
        ).toEqual(['without', 'rewrite'])
    })

    it('refuses what import would refuse of the document, beyond the file itself', async () => {
        // Published under rules this version reads differently: the schema takes it, the checks do not.
        const stored = structuredClone(shop) as Record<string, any>
        stored.actions[0].availability.visibleWhen = 'release.('
        await published(shop, stored)
        const body = await json(await exporting(person('admin')))

        expect(body).toMatchObject({ status: 422, code: 'export.invalid' })
        expect(body.errors.map((issue: { path: string }) => issue.path)).toContain(
            'document.actions[deploy].availability.visibleWhen'
        )
    })

    it('tells each place a left-out repository is still named how to leave it out there', async () => {
        const document = structuredClone(shop) as Record<string, any>
        document.sources.push({ id: 'api', connection: GITHUB, kind: 'gitlab', repo: 'acme/shop/api' })
        document.variables = [{ key: 'UPSTREAM', value: 'acme/shop' }]
        await published(document)
        const body = await json(await exporting(person('admin'), { choices: { repos: ['repo'] } }))

        expect(
            body.errors.map((issue: { path: string; message: string }) => [issue.path, issue.message])
        ).toEqual([
            [
                'document.sources[api].repo',
                'Repository acme/shop, chosen to be left out, is still named here: leave out the repository of source api too, or leave the repository in'
            ],
            [
                'document.variables[UPSTREAM].value',
                'Repository acme/shop, chosen to be left out, is still named here: leave the value of variable UPSTREAM out too (its box on the Export page), or leave the repository in'
            ]
        ])
        expect(body.errors.map(({ words }: { words: unknown }) => words)).toEqual(
            [
                ['source', 'api'],
                ['variable_out', 'UPSTREAM']
            ].map(([fix, name]) => ({ id: 'CFG-610', params: { repo: 'acme/shop', fix, name } }))
        )
    })

    it('blames too many placeholders only when there are too many', async () => {
        await published()
        const body = await json(
            await exporting(person('admin'), {
                kind: 'grant.template',
                metadata: { id: 'shop', name: 'Shop', version: '1.0.0', description: 'x'.repeat(250) }
            })
        )

        expect(body).toMatchObject({
            status: 422,
            errors: [{ code: 'CFG-113', path: 'metadata.description' }]
        })
        expect(body.detail).toBe(
            'Import would refuse this file for what is listed in errors: fix each, then export again.'
        )
    })

    it('exports only the revision the choices were made from', async () => {
        await published()
        const admin = person('admin')
        const moved = await exporting(admin, { revision: 2 })

        expect(moved.status).toBe(409)
        expect(await json(moved)).toMatchObject({
            code: 'export.revision_changed',
            words: { id: 'export.revision_changed', params: { published: 1, chosen: 2 } }
        })
        expect((await exporting(admin, { revision: 1 })).status).toBe(200)
    })

    it('leaves no value out that whoever imports could not give back as it was', async () => {
        const document = structuredClone(shop) as Record<string, any>
        document.variables = [
            { key: 'REGION', value: 'ap-southeast-1' },
            { key: 'NOTE', value: 'line 1\nline 2' },
            { key: 'EMPTY', value: '' },
            { key: 'PADDED', value: ' eu ' },
            { key: 'LONG', value: 'x'.repeat(1001) }
        ]
        await published(document)
        const response = await exporting(person('admin'), {
            choices: { variables: ['REGION', 'NOTE', 'EMPTY', 'PADDED', 'LONG'] }
        })
        const body = await json(response)

        expect(response.status).toBe(422)
        expect(body.errors.map((error: { pointer: string }) => error.pointer)).toEqual([
            '/choices/variables/1',
            '/choices/variables/2',
            '/choices/variables/3',
            '/choices/variables/4'
        ])
        expect(body.detail).toContain('Variable NOTE spans lines or holds control characters')
        expect(body.detail).toContain('Variable EMPTY is empty')
        expect(body.words).toEqual({
            id: 'validation.failed.unfit_values',
            params: { names: ['NOTE', 'EMPTY', 'PADDED', 'LONG'] }
        })
        expect(body.errors.map(({ words }: { words: unknown }) => words)).toEqual(
            [
                ['NOTE', 'lines'],
                ['EMPTY', 'empty'],
                ['PADDED', 'spaces'],
                ['LONG', 'long']
            ].map(([name, why]) => ({ id: 'invalid.export_value', params: { name, why } }))
        )
        expect(body.errors.flatMap(untold)).toEqual([])
    })

    it('says how to need fewer placeholders when a template needs too many', async () => {
        const document = structuredClone(shop) as Record<string, any>
        // Fifty buttons, each with people of its own to run and approve it: a placeholder per list.
        document.actions = Array.from({ length: 50 }, (_, at) => ({
            ...shop.actions[0],
            id: `deploy-${at}`,
            label: `Deploy ${at}`,
            guards: {
                run: { roles: [], users: [`runner${at}@acme.test`], groups: [] },
                approve: { roles: [], users: [`approver${at}@acme.test`], groups: [] }
            }
        }))
        await published(document)
        const body = await json(
            await exporting(person('admin'), {
                kind: 'grant.template',
                metadata: { id: 'shop', name: 'Shop', version: '1.0.0', description: 'A shop.' }
            })
        )

        expect(body).toMatchObject({ status: 422, errors: [{ code: 'CFG-113' }] })
        expect(body.detail).toMatch(
            /^This export needs 101 placeholders and a file holds at most 100\. A template/
        )
        expect(body.words).toEqual({
            id: 'export.invalid.placeholders_template',
            params: { placeholders: 101, max: 100 }
        })

        // A project's own export keeps every list it is not asked to leave out.
        const own = await json(await exporting(person('admin'), { choices: { users: true } }))

        expect(own.words).toMatchObject({ id: 'export.invalid.placeholders_project' })
        expect(own.detail).toContain('Leave fewer values out.')
    })

    it('says when the published configuration is too large to read, which publishing again does not mend', async () => {
        await published(shop, { ...shop, notes: 'x'.repeat(300 * 1024) })
        const body = await json(await exporting(person('admin')))

        expect(body).toMatchObject({ status: 409, code: 'export.invalid', errors: [{ code: 'CFG-407' }] })
        expect(body.detail).toContain('Remove what it does not need in a draft')
        expect(body.words).toEqual({ id: 'export.invalid.too_large' })
    })

    it('says when the published configuration cannot be read by this version', async () => {
        await published(shop, { schemaVersion: SCHEMA_VERSION, project: { slug: 'shop', name: 'Shop' } })
        const response = await exporting(person('admin'))

        expect(response.status).toBe(409)
        expect(await json(response)).toMatchObject({
            code: 'export.invalid',
            words: { id: 'export.invalid.unreadable' },
            errors: expect.arrayContaining([expect.objectContaining({ path: 'environments' })])
        })
    })

    it('exports only what is published, for those who may change it', async () => {
        const admin = person('admin')

        expect(await json(await exporting(admin))).toMatchObject({
            status: 404,
            code: 'not_found',
            words: { id: 'not_found.config_project', params: { ref: 'shop' } }
        })

        await store.createProject({ id: ids.next(), orgId: org, slug: 'shop', name: 'Shop', now })
        expect(await json(await exporting(admin))).toMatchObject({
            status: 409,
            code: 'project.not_published',
            words: { id: 'project.not_published.export', params: { slug: 'shop' } }
        })
        expect(await json(await exporting(person('member')))).toMatchObject({
            status: 403,
            code: 'auth.forbidden',
            words: { id: 'auth.forbidden.export', params: { project: 'shop' } }
        })
        expect((await exporting({ origin: BASE })).status).toBe(401)
    })

    it('checks who asks before reading the body, and says what in the request is wrong', async () => {
        await published()

        // Too large, from someone who may not export: refused for who they are.
        const huge = 'x'.repeat(EXPORT_BODY_LIMIT + 1)
        expect((await exporting(person('member'), huge)).status).toBe(403)

        const admin = person('admin')
        const refused = await exporting(admin, huge)
        expect(refused.status).toBe(413)
        expect(await json(refused)).toMatchObject({
            words: { id: 'request.too_large.export', params: { kb: 160 } }
        })

        const wrong = await json(
            await exporting(admin, { kind: 'grant.backup', choices: { variables: ['region'] } })
        )
        expect(wrong.status).toBe(422)
        expect(wrong.words).toEqual({ id: 'validation.failed.export_body' })
        expect(wrong.errors.map((issue: { pointer: string }) => issue.pointer).sort()).toEqual([
            '/choices/variables/0',
            '/kind'
        ])
    })
})
