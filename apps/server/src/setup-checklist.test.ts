// SPDX-License-Identifier: Apache-2.0
// GET /api/v1/projects/{project}/setup-checklist on SQLite: what a project still needs, from what is stored.

import { type ConnectionStatus, type ProjectConfig, SCHEMA_VERSION } from '@grantgate/config-model'
import { ConnectorError, type LookupItem, type LookupResult } from '@grantgate/connector-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { z } from 'zod'
import type { ReadLookup } from './connection-lookups.ts'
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

const inputs = (names: (string | LookupItem)[], more: Partial<LookupResult> = {}): LookupResult => ({
    items: names.map((name) => (typeof name === 'string' ? { value: name, label: name } : name)),
    incomplete: false,
    ...more
})
const provider = vi.fn<ReadLookup>()

const build = (now = clock.now, { waitMs = 1000, log = { warn: vi.fn() } } = {}) =>
    appFor({
        connections: { store, vault: {} as never, clock: { now }, ids, lookup: provider },
        setupChecklist: { store, roles: store, clock: { now }, waitMs, log }
    })
/** A clock that the test moves. */
function moving() {
    const passed = { ms: 0 }
    return { passed, now: () => new Date(clock.now().getTime() + passed.ms) }
}

async function checklist({
    project = 'web',
    query = '',
    by = requester as string | null,
    app = build()
} = {}) {
    const response = await app.request(`${BASE}/api/v1/projects/${project}/setup-checklist${query}`, {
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

const second = (at: number) => ({
    id: `ship-${at}`,
    label: `Ship ${at}`,
    availability: { releaseTypes: ['web'], environments: ['staging'] }
})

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
            ['workflow', 'done'],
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
            workflow: 'not_done',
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

        expect(await checklist({ by: member })).toMatchObject({
            http: 403,
            body: {
                code: 'auth.forbidden',
                words: { id: 'auth.forbidden.configure_setup', params: { project: 'web' } }
            }
        })
        expect((await checklist({ by: null })).http).toBe(401)
        expect((await checklist({ by: person('owner', { org: ids.next() }) })).http).toBe(404)
        expect((await checklist({ project: 'absent' })).http).toBe(404)
        expect((await checklist({ query: '?check=all' })).http).toBe(422)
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
        const { passed, now } = moving()
        const app = build(now)
        const mine = () => checklist({ app })
        for (let sent = 0; sent < 30; sent++) expect((await mine()).http).toBe(200)

        const over = await mine()

        expect(over).toMatchObject({
            http: 429,
            body: { code: 'rate_limited', words: { id: 'rate_limited.checklist', params: { max: 30 } } }
        })
        expect(over.headers.get('retry-after')).toBe('60')
        passed.ms = 60_000
        expect((await mine()).http).toBe(200)
    })
})

describe('whether the workflows are set up', () => {
    let code: string

    beforeEach(async () => {
        provider.mockReset()
        code = await connection('github', 'Code', 'ok')
    })

    const workflowOf = async (app = build()) =>
        (await checklist({ query: '?check=workflow', app })).item('workflow')
    const asked = async (action: object, app = build()) => {
        await publish({ action })
        return workflowOf(app)
    }
    const said = (state: string, ...problems: object[]) => ({ state, facts: { count: 1, problems } })
    const ship = (reason: string, more: object = {}) => ({ action: 'ship', reason, ...more })
    const needed = (name: string): LookupItem => ({
        value: name,
        label: name,
        input: { type: 'text', required: true, mustSend: true }
    })

    it('asks no provider until it is asked to', async () => {
        await publish({ action: github(code) })

        const { item } = await checklist()

        expect(item('workflow')).toMatchObject(said('not_known', ship('not_checked')))
        expect(provider).not.toHaveBeenCalled()
    })

    it('reads each file once, for the lookup route too', async () => {
        provider.mockResolvedValue(inputs(['tag', 'grant_context']))
        const app = build()
        await publish({ action: github(code), actions: [{ ...second(1), ...github(code) }] })

        const first = await workflowOf(app)
        const again = await workflowOf(app)
        const looked = await app.request(
            `${BASE}/api/v1/connections/${code}/lookup/workflow_inputs?repo=acme/web&workflow=deploy.yml&ref=main`,
            { headers: { cookie: `__Host-grant_session=${requester}` } }
        )

        expect([first?.state, again?.state, looked.status]).toEqual(['done', 'done', 200])
        expect(provider).toHaveBeenCalledTimes(1)
        expect(provider.mock.calls[0]?.slice(1, 3)).toEqual([
            'workflow_inputs',
            { repo: 'acme/web', workflow: 'deploy.yml', ref: 'main' }
        ])
    })

    it('names what the workflow lacks, grant_context among it unless it is turned off', async () => {
        provider.mockResolvedValue(inputs(['environment']))
        const lacks = (missing: string[]) => said('not_done', ship('missing_inputs', { missing }))

        expect(await asked(github(code))).toMatchObject(lacks(['tag', 'grant_context']))
        expect(await asked(github(code, { includeGrantContext: false }))).toMatchObject(lacks(['tag']))
    })

    it('names what the workflow requires and the action does not send', async () => {
        provider.mockResolvedValue(inputs(['tag', 'grant_context', needed('region')]))

        expect(await asked(github(code))).toMatchObject(
            said('not_done', ship('unsent_inputs', { unsent: ['region'] }))
        )
    })

    it.each([
        [inputs([], { unusable: 'No trigger', notStartable: true }), 'not_done', 'not_startable'],
        [inputs([], { unusable: 'Too large to read' }), 'not_known', 'unreadable'],
        [inputs(['tag'], { incomplete: true }), 'not_known', 'unreadable'],
        [inputs(['tag', 'grant_context'], { incomplete: true }), 'not_known', 'unreadable'],
        // Short only of what it says of an input, the list names every one.
        [inputs(['tag'], { incomplete: true, itemsWhole: true }), 'not_done', 'missing_inputs']
    ])('judges what was read: %j', async (read, state, reason) => {
        provider.mockResolvedValue(read)

        expect(await asked(github(code))).toMatchObject(said(state, ship(reason)))
    })

    const failure = (code: ConnectorError['code'], providerStatus?: number) =>
        new ConnectorError(code, 'No', {
            retryable: false,
            sentToProvider: 'no',
            ...(providerStatus && { providerStatus })
        })

    it.each([
        [failure('not_found'), 'not_done', 'not_found'],
        [failure('rate_limited'), 'not_known', 'rate_limited'],
        [failure('invalid_request'), 'not_known', 'unreadable'],
        [failure('unavailable'), 'not_known', 'not_answered'],
        [failure('auth_failed'), 'not_known', 'unreadable'],
        [failure('unknown'), 'not_known', 'not_answered'],
        [failure('unknown', 200), 'not_known', 'unreadable'],
        [new Error('socket secret'), 'not_known', 'not_answered']
    ])('does not fail the rest where a read fails: %s', async (error, state, reason) => {
        provider.mockRejectedValue(error)
        const log = { warn: vi.fn() }

        expect(await asked(github(code), build(clock.now, { log }))).toMatchObject(said(state, ship(reason)))
        expect(JSON.stringify(log.warn.mock.calls)).not.toContain('secret')
    })

    it('waits only so long for a provider', async () => {
        provider.mockReturnValue(new Promise(() => {}))

        expect(await asked(github(code), build(clock.now, { waitMs: 20 }))).toMatchObject(
            said('not_known', ship('not_answered'))
        )
    })

    it('does not know of an input it did not understand that is not sent', async () => {
        const unsure = (name: string): LookupItem => ({
            value: name,
            label: name,
            input: { type: 'text', required: false, mustSendUnknown: true }
        })
        const short = { incomplete: true, itemsWhole: true as const }
        provider.mockResolvedValue(inputs(['tag', 'grant_context', unsure('region')], short))

        expect(await asked(github(code))).toMatchObject(said('not_known', ship('unreadable')))
        provider.mockResolvedValue(inputs([unsure('tag'), 'grant_context'], short))
        expect(await asked(github(code, { ref: 'next' }))).toMatchObject(said('done'))
    })

    it.each([
        ['is slow', () => new Promise<never>(() => {})],
        ['fails', () => Promise.reject(failure('unavailable'))],
        ['is refused for now', () => Promise.reject(failure('rate_limited'))]
    ])('keeps what was found wrong where the next read %s', async (_how, next) => {
        const { passed, now } = moving()
        const app = build(now, { waitMs: 20 })
        provider.mockResolvedValue(inputs(['tag']))
        const wrong = said('not_done', ship('missing_inputs', { missing: ['grant_context'] }))
        expect(await asked(github(code), app)).toMatchObject(wrong)
        provider.mockImplementation(next)
        passed.ms = 60_000

        expect(await workflowOf(app)).toMatchObject(wrong)
        expect(provider).toHaveBeenCalledTimes(2)
    })

    it('forgets what was read of a file once it is found to be gone', async () => {
        const { passed, now } = moving()
        const app = build(now)
        provider.mockResolvedValue(inputs(['tag', 'grant_context']))
        expect((await asked(github(code), app))?.state).toBe('done')
        provider.mockRejectedValue(failure('not_found'))
        passed.ms = 60_000

        const looked = await app.request(
            `${BASE}/api/v1/connections/${code}/lookup/workflow_inputs?repo=acme/web&workflow=deploy.yml&ref=main`,
            { headers: { cookie: `__Host-grant_session=${requester}` } }
        )

        expect(looked.status).toBe(422)
        expect(await workflowOf(app)).toMatchObject(said('not_done', ship('not_found')))
    })

    it('gives every file its turn where reads fail every time', async () => {
        provider.mockRejectedValue(failure('unavailable'))
        const { passed, now } = moving()
        const app = build(now)
        const file = (at: number) => github(code, { workflow: `w${at}.yml` })
        const others = Array.from({ length: 9 }, (_, at) => ({ ...second(at + 1), ...file(at + 1) }))
        await publish({ action: file(0), actions: others })
        const read = () => provider.mock.calls.map((call) => call[2].workflow)
        const files = (...at: number[]) => at.map((each) => `w${each}.yml`)

        await workflowOf(app)
        expect(read()).toEqual(files(0, 1, 2, 3, 4, 5))
        passed.ms = 60_000
        await workflowOf(app)
        expect(read().slice(6)).toEqual(files(6, 7, 8, 9, 0, 1))
        passed.ms = 120_000
        await workflowOf(app)
        // Then those not tried since the first minute; among the rest, in the order of their actions.
        expect(read().slice(12)).toEqual(files(2, 3, 4, 5, 0, 1))
    })

    it.each([
        [{ ref: '{{ release.commit.branch }}' }, 'not_known', 'templated'],
        [{ repo: '{{ project.vars.REPO }}' }, 'not_known', 'templated'],
        [{ repo: undefined }, 'not_done', 'not_configured'],
        [{ ref: ' ' }, 'not_done', 'not_configured'],
        [{ repo: `\${REPO}` }, 'not_done', 'not_configured'],
        [{ workflow: 'dir/deploy.yml' }, 'not_done', 'not_configured']
    ])('reads no file for %j', async (config, state, reason) => {
        expect(await asked(github(code, config))).toMatchObject(said(state, ship(reason)))
        expect(provider).not.toHaveBeenCalled()
    })

    it('reads none with a connection that is not a GitHub one, or is turned off', async () => {
        for (const id of [
            ids.next(),
            await connection('http', 'Hook', 'ok'),
            await connection('github', 'Old', 'disabled')
        ]) {
            await draftedAction(github(id))
            expect(await workflowOf()).toMatchObject(said('not_known', ship('no_connection')))
            await store.discardDraft(...(await openDraft()))
        }
        expect(provider).not.toHaveBeenCalled()
    })

    it('says where the project may not use a connection, and reads no file with it', async () => {
        const chat = await connection('google_chat', 'Chat', 'ok')
        await publish({
            action: github(code),
            channels: [{ id: 'team', kind: 'google_chat', connection: chat, target: 'spaces/AAAA' }]
        })
        await drafted({ sources: [{ id: 'main', kind: 'github', connection: code, repo: 'acme/web' }] })
        const app = build()
        expect((await checklist({ app })).item('publish')?.facts).toEqual({ revision: 2, errors: 0 })
        const theirs = { expectedRowVersion: 1, projectIds: [ids.next()], movesAddress: false as const }
        for (const id of [code, chat]) {
            await store.updateConnection(scope, { id, by: requester, now: requestTime, ...theirs })
        }

        const { item } = await checklist({ query: '?check=workflow', app })

        // Publishing is checked again for the new limits, and refuses only what is not published already.
        expect(item('publish')?.facts).toEqual({ revision: 2, errors: 1 })
        expect(item('source')?.facts).toMatchObject({ refused: [{ id: 'main', codes: ['CFG-215'] }] })
        expect(item('first_action')?.facts).toMatchObject({ refused: [] })
        for (const [key, id, name] of [
            ['source', 'main', 'Code'],
            ['first_action', 'ship', 'Code'],
            ['channels', 'team', 'Chat']
        ] as const) {
            expect(item(key)).toMatchObject({
                state: 'not_done',
                facts: { unhealthy: [{ id, connection: name, status: 'not_allowed' }] }
            })
        }
        expect(item('workflow')).toMatchObject(said('not_known', ship('not_allowed')))
        expect(provider).not.toHaveBeenCalled()
    })

    it('takes the repository and branch a source gives, and refuses a templated branch of it', async () => {
        provider.mockResolvedValue(inputs(['tag', 'grant_context']))
        await publish({ action: github(code, { repo: undefined, ref: undefined }) })
        const sourced = async (defaultBranch: string) => {
            const source = { id: 'main', kind: 'github', connection: code, repo: 'acme/app', defaultBranch }
            const published = (await store.getPublished(projectId))?.document as object
            const document = JSON.stringify({ ...published, sources: [source] })
            exec('UPDATE config_revision SET document = ? WHERE id = ?', document, rev)
            return workflowOf()
        }

        expect(await sourced('{{ project.vars.BRANCH }}')).toMatchObject(
            said('not_done', ship('not_configured'))
        )
        expect(await sourced('trunk')).toMatchObject(said('done'))
        expect(provider.mock.calls.map((call) => call[2])).toEqual([
            { repo: 'acme/app', workflow: 'deploy.yml', ref: 'trunk' }
        ])
    })

    it('gets further each minute with many files, and leaves reads to the lists', async () => {
        provider.mockResolvedValue(inputs(['tag', 'grant_context']))
        const { passed, now } = moving()
        const app = build(now)
        const file = (at: number) => github(code, { workflow: `w${at}.yml` })
        const others = Array.from({ length: 9 }, (_, at) => ({ ...second(at + 1), ...file(at + 1) }))
        await publish({ action: file(0), actions: others })
        const look = () =>
            app.request(
                `${BASE}/api/v1/connections/${code}/lookup/workflow_inputs?repo=acme/web&workflow=other.yml`,
                { headers: { cookie: `__Host-grant_session=${requester}` } }
            )

        const first = await workflowOf(app)
        const refused = ['ship-6', 'ship-7', 'ship-8', 'ship-9']
        expect(first?.facts).toEqual({
            count: 10,
            problems: refused.map((action) => ({ action, reason: 'rate_limited' }))
        })
        expect((await look()).status).toBe(200)
        passed.ms = 60_000
        expect(await workflowOf(app)).toMatchObject({ state: 'done', facts: { problems: [] } })
        expect(provider).toHaveBeenCalledTimes(11)
    })

    it('reads again after a minute what it found wrong', async () => {
        const { passed, now } = moving()
        const app = build(now)
        provider.mockResolvedValue(inputs(['environment']))
        expect((await asked(github(code), app))?.state).toBe('not_done')
        provider.mockResolvedValue(inputs(['tag', 'grant_context']))

        expect((await workflowOf(app))?.state).toBe('not_done')
        passed.ms = 60_000
        expect((await workflowOf(app))?.state).toBe('done')
        passed.ms = 5 * 60_000
        expect((await workflowOf(app))?.state).toBe('done')
        expect(provider).toHaveBeenCalledTimes(2)
    })
})
