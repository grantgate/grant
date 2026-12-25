// SPDX-License-Identifier: Apache-2.0
// Executor settings, checked by their connectors at draft validation, publish and import (CFG-502): the real
// connectors, store and routes. What is already published is read without these checks.

import {
    diffConfig,
    documentHash,
    parseConfig,
    projectConfig,
    SCHEMA_VERSION,
    summarizeChanges
} from '@grantgate/config-model'
import { checkConfig } from '@grantgate/core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EXAMPLES } from '../../../packages/config-model/src/examples.fixtures.ts'
import { CONNECTORS, orgConnectionOf } from './connectors.ts'
import { CHECK_CONTEXT } from './project-config.ts'
import {
    appFor,
    BASE,
    clock,
    ids,
    orgId,
    person,
    post,
    projectId,
    releaseId,
    requestTime,
    rev,
    setUp,
    store,
    tearDown
} from './run-decision.fixtures.ts'

const GITHUB = '0193f2c4-0000-7000-8000-000000000001'
const HTTP = '0193f2c4-0000-7000-8000-000000000002'

const availability = { releaseTypes: ['web'], environments: ['staging'] }
const action = (id: string, executor: object, more: object = {}) => ({
    id,
    label: id,
    availability,
    executor,
    ...more
})
const github = (config: object, more: object = {}) =>
    action('deploy', { connection: GITHUB, kind: 'github.workflow_dispatch', config }, more)
const http = (config: object, more: object = {}) =>
    action('hook', { connection: HTTP, kind: 'http.request', config }, more)
const ship = action('ship', { kind: 'manual.checklist' })

function documentOf(actions: object[], more: object = {}) {
    return {
        schemaVersion: SCHEMA_VERSION,
        project: { slug: 'web', name: 'Web' },
        environments: [{ id: 'staging', name: 'Staging' }],
        releaseTypes: [
            {
                id: 'web',
                name: 'Web',
                detection: { sources: [{ kind: 'api' }] },
                matching: { tagPattern: { value: 'v*' } }
            }
        ],
        actions,
        secrets: [{ name: 'DEPLOY_TOKEN' }],
        ...more
    }
}

const sources = [{ id: 'repo', connection: GITHUB, kind: 'github', repo: 'acme/web', defaultBranch: 'main' }]

const goodGithub = github({ workflow: 'deploy.yml' })
const goodHttp = http({
    method: 'POST',
    path: '/apps/{{ project.slug }}',
    headers: { 'X-Deploy-Key': '{{ secrets.DEPLOY_TOKEN }}' },
    auth: { type: 'bearer', secret: '{{ secrets.DEPLOY_TOKEN }}' },
    runRef: { pointer: '/id' },
    links: [{ label: 'Logs', pointer: '/logs' }]
})

/** A workflow given with its folder, and no repository to take from a source. */
const badGithub = github({ workflow: '.github/workflows/deploy.yml' })
/** A method that does not exist. */
const badHttp = http({ method: 'FETCH', path: '/hook' })

interface Said {
    path: string
    code: string
    message: string
}
const said = (issues: Said[]) => issues.map((issue) => `${issue.code} ${issue.path}`)

describe('executor settings over HTTP', () => {
    let app: ReturnType<typeof appFor>

    beforeEach(async () => {
        await setUp()
        // A version an export can name.
        app = appFor(
            { projects: { store, clock, ids }, runStart: { store, clock, ids } },
            { version: '0.1.0' }
        )

        for (const [id, kind] of [
            [GITHUB, 'github'],
            [HTTP, 'http']
        ] as const) {
            await store.createConnection({
                id,
                orgId,
                kind,
                name: kind,
                config: {},
                connectorVersion: '0.0.0',
                createdBy: ids.next(),
                now: requestTime,
                secrets: []
            })
        }
    })

    afterEach(tearDown)

    const call = async (user: string, method: string, path: string, body?: unknown, etag?: string | null) => {
        const response = await app.request(`${BASE}/api/v1/projects${path}`, {
            method,
            headers: {
                origin: BASE,
                'content-type': 'application/json',
                cookie: `__Host-grant_session=${user}`,
                ...(etag && { 'if-match': etag })
            },
            ...(body !== undefined && { body: JSON.stringify(body) })
        })

        return {
            status: response.status,
            etag: response.headers.get('etag'),
            body: (await response.json()) as Record<string, any>
        }
    }

    /** Opens a draft of the published revision, or writes over the one open, and answers its ETag. */
    async function draft(user: string, document: unknown, base = rev) {
        const open = await call(user, 'GET', '/web/config/draft')
        const wrote = await call(
            user,
            'PUT',
            '/web/config/draft',
            open.etag ? { document } : { document, baseRevisionId: base },
            open.etag
        )

        expect(wrote.status).toBeLessThan(300)
        return wrote.etag as string
    }

    const publish = (user: string, etag: string) =>
        call(user, 'POST', '/web/config/publish', { acknowledgeWarnings: true }, etag)

    /** Publishes straight to the store, as a version of Grant without these checks would have. */
    async function alreadyPublished(document: unknown) {
        const { config, issues } = parseConfig(document)
        const id = ids.next()

        if (!config) {
            throw new Error(JSON.stringify(issues))
        }

        await store.openDraft({
            id,
            orgId,
            projectId,
            baseRevisionId: rev,
            document: config,
            schemaVersion: SCHEMA_VERSION,
            authorId: 'publisher',
            now: requestTime
        })
        expect(
            await store.publish({
                id,
                expectedStatus: 'draft',
                expectedVersion: 1,
                document: config,
                documentHash: await documentHash(config),
                schemaVersion: SCHEMA_VERSION,
                changeSummary: summarizeChanges(diffConfig({}, config), undefined, config),
                projections: projectConfig(config),
                project: config.project,
                publishedBy: 'publisher',
                now: requestTime
            })
        ).toMatchObject({ published: true })

        return id
    }

    it('says which setting is wrong when a draft is validated, and will not publish it', async () => {
        const owner = person('owner')
        const document = documentOf([badGithub, badHttp])
        const etag = await draft(owner, document)
        const validated = await call(owner, 'POST', '/web/config/validate', {})

        expect(validated.body.valid).toBe(false)
        expect(said(validated.body.errors)).toEqual([
            'executor.github.invalid_repo actions[deploy].executor.config.repo',
            'executor.github.workflow_required actions[deploy].executor.config.workflow',
            'executor.http.invalid_method actions[hook].executor.config.method'
        ])

        const refused = await publish(owner, etag)

        expect([refused.status, refused.body.code]).toEqual([422, 'config.invalid'])
        expect(said(refused.body.errors)).toEqual(said(validated.body.errors))
    })

    it('publishes actions whose settings the connectors accept, with secrets in headers and auth', async () => {
        const owner = person('owner')
        const etag = await draft(owner, documentOf([goodGithub, goodHttp], { sources }))
        const published = await publish(owner, etag)

        expect(published.body.errors ?? []).toEqual([])
        expect(published.status).toBe(200)
    })

    it('refuses a secret in the path or the body of a request', async () => {
        const owner = person('owner')
        const leaking = http(
            { path: '/hook?token={{ secrets.DEPLOY_TOKEN }}' },
            { mapping: { token: '{{ secrets.DEPLOY_TOKEN }}' } }
        )
        const validated = await call(owner, 'POST', '/web/config/validate', {
            document: documentOf([leaking])
        })

        expect(validated.body.valid).toBe(false)
        expect(said(validated.body.errors)).toContain('TPL-120 actions[hook].executor.config.path')
        expect(validated.body.errors.map((issue: Said) => issue.path)).toContain(
            'actions[hook].mapping.token'
        )
    })

    it('keeps what is already published working, and lets a draft repair it', async () => {
        const owner = person('owner')
        const stored = await alreadyPublished(documentOf([badHttp, ship]))
        const loaded = await call(owner, 'GET', '/web/config')

        expect(loaded.status).toBe(200)
        expect(loaded.body.document.actions.map((each: { id: string }) => each.id)).toEqual(['hook', 'ship'])

        const started = await post(
            app,
            owner,
            '',
            { releaseId, releaseRevision: 1, rev: stored, actionId: 'ship', environmentId: 'staging' },
            { 'idempotency-key': ids.next(), 'x-grant-confirm': 'yes' }
        )

        expect(started.status).toBe(201)

        const etag = await draft(owner, documentOf([badHttp, ship]), stored)

        expect((await publish(owner, etag)).status).toBe(422)

        const repaired = await draft(owner, documentOf([http({ method: 'POST', path: '/hook' }), ship]))

        expect((await publish(owner, repaired)).status).toBe(200)
    })

    const wordless = action('ship', {
        kind: 'manual.checklist',
        config: { items: [{ id: 'login', text: ' ' }] }
    })
    const unusable = 'executor.manual.unusable_checklist actions[ship].executor.config.items[login].text'

    it('names the setting of a checklist no run could start, at validate, publish and approve', async () => {
        const owner = person('owner')
        const etag = await draft(owner, documentOf([wordless]))
        const validated = await call(owner, 'POST', '/web/config/validate', {})
        const refused = await publish(owner, etag)

        expect(said(validated.body.errors)).toEqual([unusable])
        expect([refused.status, refused.body.code]).toEqual([422, 'config.invalid'])
        expect(said(refused.body.errors)).toEqual([unusable])

        // Submitted by a Grant that did not check it, and approved by one that does.
        const open = await call(owner, 'GET', '/web/config/draft')
        const { id, draftVersion, document } = open.body
        const { config } = parseConfig(document)

        if (!config) throw new Error('The draft does not parse')

        const summary = summarizeChanges(diffConfig({}, config), undefined, config)

        expect(await store.requestApproval(id, draftVersion, summary, requestTime, owner)).toBe(true)

        const pending = await call(owner, 'GET', '/web/config/draft')
        const approved = await call(
            person('admin'),
            'POST',
            `/web/config/revisions/${id}/approve`,
            { acknowledgeWarnings: true },
            pending.etag
        )

        expect([approved.status, approved.body.code]).toEqual([422, 'config.invalid'])
        expect(said(approved.body.errors)).toEqual([unusable])
    })

    it('moves such a checklist with a warning, for the new draft to repair', async () => {
        const owner = person('owner')

        await alreadyPublished(documentOf([wordless]))
        const exported = await call(owner, 'POST', '/web/export', {})
        const checked = await call(owner, 'POST', '/import/check', { envelope: exported.body })
        const inFile = unusable.replace(' ', ' document.')

        expect([exported.status, exported.body.errors]).toEqual([200, undefined])
        expect(checked.body.errors).toEqual([])
        expect(said(checked.body.warnings)).toContain(inFile)

        const imported = await call(owner, 'POST', '/import', {
            envelope: exported.body,
            project: { slug: 'moved', name: 'Moved' },
            reviewedRisks: true
        })

        expect(imported.status).toBe(201)

        const validated = await call(owner, 'POST', '/moved/config/validate', {})

        expect(said(validated.body.errors)).toEqual([unusable])
    })

    // A transfer repairs, a publish refuses: an import only makes a draft, which can hold mistakes.
    it('moves a published project that publishing would now refuse, for its new draft to repair', async () => {
        const owner = person('owner')
        const leaking = http({ method: 'FETCH', path: '/hook?token={{ secrets.DEPLOY_TOKEN }}' })
        const wrong = [
            'TPL-120 actions[hook].executor.config.path',
            'executor.http.invalid_method actions[hook].executor.config.method'
        ]
        const inFile = wrong.map((each) => each.replace(' ', ' document.'))

        await alreadyPublished(documentOf([leaking, ship]))
        const exported = await call(owner, 'POST', '/web/export', {})

        expect(exported.body.errors).toBeUndefined()
        expect(exported.status).toBe(200)

        const checked = await call(owner, 'POST', '/import/check', { envelope: exported.body })

        expect(checked.body.errors).toEqual([])
        expect(said(checked.body.warnings)).toEqual(expect.arrayContaining(inFile))

        const imported = await call(owner, 'POST', '/import', {
            envelope: exported.body,
            project: { slug: 'moved', name: 'Moved' },
            bindings: { CONNECTION_HTTP: HTTP },
            reviewedRisks: true
        })

        expect(imported.status).toBe(201)

        const validated = await call(owner, 'POST', '/moved/config/validate', {})

        // The answer speaks of the draft it made, as publishing will.
        expect(said(validated.body.errors)).toEqual(wrong)
        expect([imported.body.errors, imported.body.warnings]).toEqual([
            validated.body.errors,
            validated.body.warnings
        ])
    })

    const envelope = (document: unknown) => ({
        kind: 'grant.template',
        exportVersion: 1,
        grantVersion: '0.1.0',
        metadata: { id: 'web-app', name: 'Web app', version: '1.0.0', description: 'Ship a web app.' },
        placeholders: {
            CONNECTION_GITHUB: { type: 'connection', capability: 'executor', connectorKind: 'github' },
            REPO: { type: 'value', description: 'Repository', example: 'acme/web' }
        },
        secrets: [],
        document
    })

    /** A template whose repository and connection are chosen by whoever imports it. */
    const template = (executor: object) =>
        envelope({
            ...documentOf(
                [
                    action('deploy', {
                        connection: '${CONNECTION_GITHUB}',
                        kind: 'github.workflow_dispatch',
                        config: executor
                    })
                ],
                {
                    sources: [
                        { id: 'repo', connection: '${CONNECTION_GITHUB}', kind: 'github', repo: '${REPO}' }
                    ]
                }
            ),
            secrets: []
        })

    const importing = (user: string, path: string, file: unknown, repo = 'acme/web') =>
        call(user, 'POST', path, {
            ...(path === '/import/check'
                ? { envelope: file }
                : {
                      envelope: file,
                      project: { slug: 'shop', name: 'Shop' },
                      bindings: { CONNECTION_GITHUB: GITHUB, REPO: repo },
                      reviewedRisks: true
                  })
        })

    it('warns of the actions of an export to import, before their connection is chosen', async () => {
        const owner = person('owner')
        const good = await importing(owner, '/import/check', template({ workflow: 'deploy.yml' }))
        const connectors = (issues: Said[]) => said(issues).filter((each) => each.startsWith('executor.'))

        // The repository is not chosen yet: nothing is asked of the branch its source will give.
        expect([good.body.errors, connectors(good.body.warnings)]).toEqual([[], []])

        const checked = await importing(owner, '/import/check', template({ workflow: 'ci/deploy.yml' }))

        expect(checked.body.errors).toEqual([])
        expect(connectors(checked.body.warnings)).toEqual([
            'executor.github.workflow_required document.actions[deploy].executor.config.workflow'
        ])
    })

    it('imports a value a connector will not take, says so, and leaves publishing to refuse it', async () => {
        const owner = person('owner')
        const file = template({ workflow: 'deploy.yml' })
        const imported = await importing(owner, '/import', file, 'acme/group/web')

        expect(imported.status).toBe(201)
        // The action took the value from the source, so that is where it is said to be wrong.
        expect(said(imported.body.errors)).toEqual(['executor.github.invalid_repo sources[repo].repo'])

        const validated = await call(owner, 'POST', '/shop/config/validate', {})

        expect(validated.body.errors).toEqual(imported.body.errors)
    })

    it('says that publishing will ask for a connection left to choose', async () => {
        const owner = person('owner')
        const imported = await call(owner, 'POST', '/import', {
            envelope: template({ workflow: 'deploy.yml' }),
            project: { slug: 'shop', name: 'Shop' },
            bindings: { REPO: 'acme/web' },
            reviewedRisks: true
        })

        expect(imported.status).toBe(201)
        expect(said(imported.body.errors)).toContain('CFG-604 actions[deploy].executor.connection')

        const validated = await call(owner, 'POST', '/shop/config/validate', {})

        expect(validated.body.errors).toEqual(imported.body.errors)
    })

    // Only the values chosen make these wrong, so the check of the file said nothing of them.
    it.each(['acme/{{ project.slug', '{{ secrets.DEPLOY_TOKEN }}'])(
        'says what publishing will refuse of the value %j chosen at import',
        async (repo) => {
            const owner = person('owner')
            // Bound into the action itself: a source's own repository is held to `owner/name` already.
            const config = { repo: '${REPO}', workflow: 'deploy.yml', ref: 'main' }
            const connection = '${CONNECTION_GITHUB}'
            const file = envelope({
                ...documentOf([action('deploy', { connection, kind: 'github.workflow_dispatch', config })]),
                secrets: []
            })
            const imported = await importing(owner, '/import', file, repo)

            expect(imported.status).toBe(201)
            expect(imported.body.errors.length).toBeGreaterThan(0)

            for (const issue of imported.body.errors) {
                expect(issue).toMatchObject({
                    severity: 'error',
                    path: 'actions[deploy].executor.config.repo'
                })
            }

            const validated = await call(owner, 'POST', '/shop/config/validate', {})

            expect(validated.body.errors).toEqual(imported.body.errors)
        }
    )

    // The examples are what a person starts from: the connectors must take their settings.
    it.each(Object.entries(EXAMPLES))('finds nothing wrong with the settings of %s', (_name, example) => {
        const placeholders = JSON.stringify(example).matchAll(/\$\{(CONNECTION_[A-Z]+)\}/g)
        const connections = new Map(
            [...placeholders].map(([, name]) => [
                name as string,
                orgConnectionOf((name as string).split('_')[1]?.toLowerCase() as string, CONNECTORS)
            ])
        )
        const { errors } = checkConfig(example, { ...CHECK_CONTEXT, connections, requireBound: false })

        expect(errors.filter((issue) => /^(CFG-502|executor\.)/.test(issue.code))).toEqual([])
    })
})
