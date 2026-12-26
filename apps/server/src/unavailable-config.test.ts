// SPDX-License-Identifier: Apache-2.0
// What this version cannot run (CFG-506), at draft validation, publish, approval and import: the real store
// and routes. What is already published is read without the check.

import {
    diffConfig,
    documentHash,
    parseConfig,
    projectConfig,
    SCHEMA_VERSION,
    summarizeChanges
} from '@grantgate/config-model'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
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

const action = (id: string, more: object = {}) => ({
    id,
    label: id,
    availability: { releaseTypes: ['web'], environments: ['staging'] },
    executor: { kind: 'manual.checklist', config: { items: [{ id: 'tell', text: 'Tell the team' }] } },
    result: { mode: 'manual' },
    ...more
})

const documentOf = (actions: object[]) => ({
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
    actions
})

const remote = { url: '/regions', itemsPath: 'items', valueField: 'id', labelField: 'name' }
/** Each is something a press of its button would be refused for. */
const cannot = [
    action('build', { executor: { kind: 'grant.internal' }, result: {} }),
    action('pick', { inputs: [{ key: 'who', label: 'Who', type: 'user' }] }),
    action('region', {
        inputs: [{ key: 'region', label: 'Region', type: 'select', options: { remote } }]
    }),
    action('team', { guards: { run: { groups: ['release-team'] } } })
]
const places = [
    'CFG-506 actions[build].executor.kind',
    'CFG-506 actions[pick].inputs[who].type',
    'CFG-506 actions[region].inputs[region].options.remote',
    'CFG-506 actions[team].guards.run.groups'
]

interface Said {
    path: string
    code: string
}
/** What these routes answer, as far as it is read here. */
interface Answer {
    code?: string
    valid?: boolean
    errors?: Said[]
    warnings?: Said[]
    id: string
    draftVersion: number
    revisionId?: string
    document?: unknown
}
/** A check of an import also lists CFG-711, of a project with no channel: only CFG-506 is read here. */
const said = (issues: Said[] = []) =>
    issues.filter(({ code }) => code === 'CFG-506').map((issue) => `${issue.code} ${issue.path}`)

describe('publishing what cannot be run', () => {
    let app: ReturnType<typeof appFor>

    beforeEach(async () => {
        await setUp()
        // A version an export can name.
        app = appFor(
            { projects: { store, clock, ids }, runStart: { store, clock, ids } },
            { version: '0.1.0' }
        )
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
            body: (await response.json()) as Answer
        }
    }

    const draft = async (user: string, document: unknown) => {
        const wrote = await call(user, 'PUT', '/web/config/draft', { document, baseRevisionId: rev })

        expect(wrote.status).toBeLessThan(300)
        return wrote.etag as string
    }

    /** Publishes straight to the store, as a version of Grant without this check would have. */
    async function alreadyPublished(document: unknown) {
        const { config, issues } = parseConfig(document)
        const id = ids.next()

        if (!config) throw new Error(JSON.stringify(issues))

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

    it('names each at validate, and will publish none', async () => {
        const owner = person('owner')
        const etag = await draft(owner, documentOf(cannot))
        const validated = await call(owner, 'POST', '/web/config/validate', {})

        expect([validated.body.valid, said(validated.body.errors)]).toEqual([false, places])

        const refused = await call(owner, 'POST', '/web/config/publish', { acknowledgeWarnings: true }, etag)

        expect([refused.status, refused.body.code]).toEqual([422, 'config.invalid'])
        expect(said(refused.body.errors)).toEqual(places)
        // Nothing of it was published.
        expect((await call(owner, 'GET', '/web/config')).body.revisionId).toBe(rev)
    })

    it('publishes what the server can run', async () => {
        const owner = person('owner')
        const etag = await draft(owner, documentOf([action('ship')]))
        const published = await call(
            owner,
            'POST',
            '/web/config/publish',
            { acknowledgeWarnings: true },
            etag
        )

        expect([published.status, published.body.errors]).toEqual([200, undefined])
    })

    it('does not approve a revision that was submitted before the check', async () => {
        const owner = person('owner')

        await draft(owner, documentOf(cannot))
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
        expect(said(approved.body.errors)).toEqual(places)
    })

    it('publishes an input that a condition may hide, once its warning is acknowledged', async () => {
        const owner = person('owner')
        const hidden = { key: 'who', label: 'Who', type: 'user', visibleWhen: 'false' }
        const etag = await draft(owner, documentOf([action('ship', { inputs: [hidden] })]))
        const unread = await call(owner, 'POST', '/web/config/publish', {}, etag)

        expect(unread.body.code).toBe('config.unacknowledged_warnings')
        expect(said(unread.body.warnings)).toEqual(['CFG-506 actions[ship].inputs[who].type'])

        const published = await call(
            owner,
            'POST',
            '/web/config/publish',
            { acknowledgeWarnings: true },
            etag
        )

        expect(published.status).toBe(200)
    })

    it('keeps what is already published running as it did', async () => {
        const owner = person('owner')
        const stored = await alreadyPublished(documentOf([...cannot, action('ship')]))
        const started = await post(
            app,
            owner,
            '',
            { releaseId, releaseRevision: 1, rev: stored, actionId: 'ship', environmentId: 'staging' },
            { 'idempotency-key': ids.next(), 'x-grant-confirm': 'yes' }
        )

        expect(started.status).toBe(201)
    })

    it('moves a published project with a warning, for its new draft to repair', async () => {
        const owner = person('owner')

        await alreadyPublished(documentOf(cannot))
        const exported = await call(owner, 'POST', '/web/export', {})
        const checked = await call(owner, 'POST', '/import/check', { envelope: exported.body })
        const inFile = places.map((each) => each.replace(' ', ' document.'))

        expect([exported.status, said(exported.body.errors)]).toEqual([200, []])
        expect(said(checked.body.errors)).toEqual([])
        expect(said(checked.body.warnings)).toEqual(inFile)

        const imported = await call(owner, 'POST', '/import', {
            envelope: exported.body,
            project: { slug: 'moved', name: 'Moved' },
            reviewedRisks: true
        })

        expect(imported.status).toBe(201)

        const validated = await call(owner, 'POST', '/moved/config/validate', {})

        // The draft it made is told as publishing will tell it.
        expect(said(validated.body.errors)).toEqual(places)
    })
})
