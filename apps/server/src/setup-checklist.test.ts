// SPDX-License-Identifier: Apache-2.0
// GET /api/v1/projects/{project}/setup-checklist on SQLite: what a project still needs, from what is stored.

import { type ConnectionStatus, type ProjectConfig, SCHEMA_VERSION } from '@grantgate/config-model'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { z } from 'zod'
import {
    appFor,
    BASE,
    clock,
    exec,
    grant,
    ids,
    orgId,
    person,
    projectId,
    publish,
    requester,
    requestTime,
    rev,
    scope,
    setUp,
    store,
    tearDown
} from './run-decision.fixtures.ts'
import type { setupChecklistAnswer } from './setup-checklist.docs.ts'

type Checklist = z.infer<typeof setupChecklistAnswer>

beforeEach(setUp)
afterEach(tearDown)

const build = (now = clock.now) => appFor({ setupChecklist: { store, roles: store, clock: { now } } })

async function checklist({ project = 'web', by = requester as string | null, app = build() } = {}) {
    const response = await app.request(`${BASE}/api/v1/projects/${project}/setup-checklist`, {
        headers: { ...(by && { cookie: `__Host-grant_session=${by}` }) }
    })
    const body = (await response.json()) as Checklist & { code?: string }
    const item = (key: string) => body.items.find((each) => each.key === key)

    return { http: response.status, headers: response.headers, body, item }
}
const states = ({ items }: Checklist) => Object.fromEntries(items.map(({ key, state }) => [key, state]))

async function connection(kind: string, name: string, status: ConnectionStatus) {
    const id = ids.next()
    const written = { id, orgId, kind, name, config: {}, connectorVersion: '1', secrets: [] }
    await store.createConnection({ ...written, createdBy: requester, now: requestTime })
    if (status !== 'pending') {
        const result = { rowVersion: 1, status, detail: null, checkedAt: requestTime }
        expect(await store.recordConnectionStatus(scope, id, result)).toBe(true)
    }
    return id
}

/** A project of the organization with nothing published, and `document` as its draft where there is one. */
async function unpublished(slug: string, document?: object) {
    const id = ids.next()
    await store.createProject({ id, orgId, slug, name: slug, now: requestTime })
    if (!document) return
    const draft = { id: ids.next(), orgId, projectId: id, baseRevisionId: null, document }
    await store.openDraft({ ...draft, schemaVersion: SCHEMA_VERSION, authorId: requester, now: requestTime })
}

/** A draft that is what is published, changed: publishing would refuse a connection that is not there. */
async function drafted(change: object) {
    const document = (await store.getPublished(projectId))?.document as ProjectConfig
    const draft = {
        id: ids.next(),
        orgId,
        projectId,
        baseRevisionId: rev,
        document: { ...document, ...change }
    }
    await store.openDraft({ ...draft, schemaVersion: SCHEMA_VERSION, authorId: requester, now: requestTime })
}
const openDraft = async () => {
    const draft = await store.getOpenRevision(projectId)
    return [draft?.id as string, draft?.draftVersion as number, requestTime] as const
}
/** The same, with the one action changed. */
async function draftedAction(change: object, more: object = {}) {
    const document = (await store.getPublished(projectId))?.document as ProjectConfig
    await drafted({ actions: [{ ...document.actions[0], ...change }], ...more })
}

const github = (connectionId: string, config: object = {}) => ({
    executor: {
        kind: 'github.workflow_dispatch',
        connection: connectionId,
        config: { repo: 'acme/web', workflow: 'deploy.yml', ref: 'main', ...config }
    },
    mapping: { tag: '{{ release.tag }}' }
})

describe('the setup checklist of a project', () => {
    it('is computed from what is stored', async () => {
        const { http, headers, body, item } = await checklist()

        expect([http, headers.get('cache-control')]).toEqual([200, 'no-store'])
        expect(body.configuration).toEqual({ from: 'published', unreadable: [], checked: true })
        expect(Object.entries(states(body))).toEqual([
            ['source', 'not_done'],
            ['environments', 'done'],
            ['release_types', 'done'],
            ['first_action', 'done'],
            ['channels', 'not_done'],
            ['access', 'done'],
            ['publish', 'done'],
            ['first_release', 'done']
        ])
        expect(item('environments')?.facts).toEqual({ count: 1, names: ['Staging'], refused: [] })
        expect(item('first_release')?.facts).toEqual({ tag: 'v1.2.0' })
        expect(body.items.filter(({ skippable }) => skippable).map(({ key }) => key)).toEqual([
            'source',
            'channels'
        ])
        expect(item('publish')?.facts).toEqual({ revision: 1, errors: 0 })
    })

    it('reads the draft of a project that has published nothing', async () => {
        const code = await connection('github', 'Code', 'ok')
        await unpublished('fresh', {
            schemaVersion: SCHEMA_VERSION,
            project: { slug: 'fresh', name: 'Fresh' },
            sources: [{ id: 'main', kind: 'github', connection: code, repo: 'acme/web' }],
            environments: [{ id: 'production', name: 'Production' }],
            releaseTypes: [
                {
                    id: 'release',
                    name: 'Release',
                    detection: { sources: [] },
                    matching: { tagPattern: { value: 'v*' } }
                },
                {
                    id: 'tagged',
                    name: 'Tagged',
                    detection: { sources: [{ kind: 'scm_tag', source: 'main' }] },
                    matching: { tagPattern: { value: 't*' } }
                },
                {
                    id: 'narrowed',
                    name: 'Narrowed',
                    detection: { sources: [{ kind: 'api', workflow: 'build.yml' }] },
                    matching: { tagPattern: { value: 'n*' } }
                }
            ]
        })
        await unpublished('empty')

        const fresh = await checklist({ project: 'fresh' })
        const empty = await checklist({ project: 'empty' })

        expect(fresh.body.configuration).toEqual({ from: 'draft', unreadable: [], checked: true })
        expect(fresh.item('release_types')).toMatchObject({
            state: 'not_done',
            facts: { count: 3, withoutSource: ['release', 'tagged', 'narrowed'] }
        })
        expect(states(fresh.body)).toMatchObject({
            environments: 'done',
            first_action: 'not_done',
            access: 'not_done',
            publish: 'not_done',
            first_release: 'not_done'
        })
        expect(fresh.item('publish')?.facts).toEqual({ revision: null, errors: 0 })
        expect(empty.item('publish')?.facts).toEqual({ revision: null, errors: null })
        expect(empty.body.configuration).toEqual({ from: null, unreadable: [], checked: true })
        expect(new Set(Object.values(states(empty.body)))).toEqual(new Set(['not_done']))
    })

    it('says nothing of a configuration it cannot read, and falls back to what is published', async () => {
        const broken = { schemaVersion: SCHEMA_VERSION }
        await unpublished('broken', broken)
        const draft = { id: ids.next(), orgId, projectId, baseRevisionId: rev, document: broken }
        const by = { schemaVersion: SCHEMA_VERSION, authorId: requester, now: requestTime }
        await store.openDraft({ ...draft, ...by })

        const published = await checklist()
        const unread = await checklist({ project: 'broken' })

        expect(published.body.configuration).toEqual({
            from: 'published',
            unreadable: ['draft'],
            checked: true
        })
        expect(states(published.body).environments).toBe('done')
        expect(unread.body.configuration).toEqual({ from: null, unreadable: ['draft'], checked: true })
        expect(unread.item('access')).toEqual({ key: 'access', state: 'not_known', skippable: false })
        expect(states(unread.body)).toMatchObject({ source: 'not_known', publish: 'not_done' })
        // Publishing would publish the draft: what is counted of another document says nothing of that.
        expect(published.item('publish')?.facts).toEqual({ revision: 1, errors: null })
        expect(unread.item('publish')?.facts).toEqual({ revision: null, errors: null })
    })

    it('says what is published cannot be read, and not that it is published, with a draft that reads', async () => {
        await drafted({})
        exec('UPDATE config_revision SET document = ? WHERE id = ?', '{}', rev)

        const { body, item } = await checklist()

        expect(body.configuration).toEqual({ from: 'draft', unreadable: ['published'], checked: true })
        expect(item('publish')).toMatchObject({ state: 'not_done', facts: { revision: 1, errors: 0 } })
        expect(states(body).environments).toBe('done')
    })

    it.each([
        ['ok', 'done', 'done'],
        ['pending', 'not_known', 'not_known'],
        ['degraded', 'not_known', 'done'],
        ['error', 'not_done', 'not_done'],
        ['disabled', 'not_done', 'not_done']
    ] as const)(
        'takes a %s connection as %s for what runs, %s for where cards go',
        async (status, runs, cards) => {
            const code = await connection('github', 'Code', status)
            const chat = await connection('google_chat', 'Chat', status)
            await publish({
                action: github(code),
                channels: [{ id: 'team', kind: 'google_chat', connection: chat, target: 'spaces/AAAA' }]
            })
            await drafted({ sources: [{ id: 'main', kind: 'github', connection: code, repo: 'acme/web' }] })

            const { item } = await checklist()

            expect([item('source')?.state, item('first_action')?.state]).toEqual([runs, runs])
            expect(item('channels')?.state).toBe(cards)
            const unhealthy = status === 'ok' ? [] : [{ id: 'main', connection: 'Code', status }]
            expect(item('source')?.facts).toEqual({ count: 1, unhealthy, refused: [] })
        }
    )

    it('names a connection that is not there', async () => {
        await draftedAction(github(ids.next()))

        const { item } = await checklist()

        expect(item('first_action')).toMatchObject({
            state: 'not_done',
            facts: { unhealthy: [{ id: 'ship', connection: null, status: 'missing' }] }
        })
    })

    it('is not done where publishing would refuse a connection that exists and works', async () => {
        const http = await connection('http', 'Hook', 'ok')
        const sources = [{ id: 'main', kind: 'github', connection: http, repo: 'acme/web' }]
        await draftedAction(github(http), { sources })

        const { item } = await checklist()

        for (const [key, id] of [
            ['source', 'main'],
            ['first_action', 'ship']
        ] as const) {
            expect(item(key)).toMatchObject({
                state: 'not_done',
                facts: { unhealthy: [], refused: [{ id, codes: ['CFG-201'] }] }
            })
        }
        expect(item('publish')?.facts).toEqual({ revision: 1, errors: 2 })
    })

    it('is not done for a kind of action this server cannot run, or a setting no run could take', async () => {
        const code = await connection('github', 'Code', 'ok')
        const facts = async (action: object) => {
            await draftedAction(action)
            const { item } = await checklist()
            await store.discardDraft(...(await openDraft()))
            return item('first_action')
        }
        const refused = (code: string) => ({
            state: 'not_done',
            facts: { refused: [{ id: 'ship', codes: expect.arrayContaining([code]) }] }
        })

        expect(await facts({ executor: { kind: 'gitlab.pipeline', config: {} } })).toMatchObject(
            refused('CFG-506')
        )
        expect(await facts(github(code, { ref: ' ' }))).toMatchObject(refused('executor.github.ref_required'))
    })

    it('judges the connections of environments and channels as publishing does', async () => {
        const code = await connection('github', 'Code', 'ok')
        await drafted({
            environments: [
                {
                    id: 'staging',
                    name: 'Staging',
                    health: { kind: 'connector', connection: code, application: 'web' }
                }
            ],
            channels: [{ id: 'team', kind: 'google_chat', connection: code, target: 'spaces/AAAA' }]
        })

        const { item } = await checklist()

        expect(item('environments')).toMatchObject({
            state: 'not_done',
            facts: { refused: [{ id: 'staging', codes: expect.arrayContaining(['CFG-201']) }] }
        })
        expect(item('channels')).toMatchObject({
            state: 'not_done',
            facts: { refused: [{ id: 'team', codes: ['CFG-201'] }] }
        })
    })

    it('says which actions nobody can run or approve, as publishing warns', async () => {
        await publish({
            action: {
                guards: {
                    run: { roles: [], users: ['nobody@acme.test'], groups: [] },
                    approvals: { required: 3 }
                }
            }
        })

        const { item } = await checklist()

        expect(item('access')).toMatchObject({
            state: 'not_done',
            facts: {
                count: 1,
                nobodyRuns: ['ship'],
                tooFewApprovers: [{ action: 'ship', environment: 'staging', required: 3, eligible: 2 }]
            }
        })
    })

    it('answers only who may configure the project', async () => {
        const member = person('member')
        await grant(member, ['deployer'])

        expect(await checklist({ by: member })).toMatchObject({ http: 403, body: { code: 'auth.forbidden' } })
        expect((await checklist({ by: null })).http).toBe(401)
        expect((await checklist({ by: person('owner', { org: ids.next() }) })).http).toBe(404)
        expect((await checklist({ project: 'absent' })).http).toBe(404)
        await grant(member, ['builder'])
        expect((await checklist({ by: member })).http).toBe(200)
    })

    it('checks what it reads once, from the checks a person has, and answers where none is left', async () => {
        let passed = 0
        const app = build(() => new Date(clock.now().getTime() + passed))
        const mine = () => checklist({ app })
        /** Each new connection is something else to check against. */
        const changed = async (at: number) => {
            await connection('http', `Hook ${at}`, 'ok')
            return mine()
        }
        for (let sent = 0; sent < 3; sent++) expect((await mine()).body.configuration.checked).toBe(true)
        // The first took one check and the reloads none.
        for (let at = 1; at < 15; at++) expect((await changed(at)).body.configuration.checked).toBe(true)

        const { http, body, item } = await changed(15)

        expect([http, body.configuration.checked]).toEqual([200, false])
        for (const key of ['environments', 'release_types', 'first_action']) {
            expect(item(key)).toMatchObject({ state: 'not_known', facts: { count: 1, refused: null } })
        }
        // What needs no check is still said.
        expect(states(body)).toMatchObject({ source: 'not_done', access: 'done', publish: 'done' })
        expect(item('publish')?.facts).toEqual({ revision: 1, errors: null })
        passed = 60_000
        expect((await mine()).body.configuration.checked).toBe(true)
    })

    it('takes 30 reads a minute from a person', async () => {
        let passed = 0
        const app = build(() => new Date(clock.now().getTime() + passed))
        const mine = () => checklist({ app })
        for (let sent = 0; sent < 30; sent++) expect((await mine()).http).toBe(200)

        const over = await mine()

        expect(over).toMatchObject({ http: 429, body: { code: 'rate_limited' } })
        expect(over.headers.get('retry-after')).toBe('60')
        passed = 60_000
        expect((await mine()).http).toBe(200)
    })
})
