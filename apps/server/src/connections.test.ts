// SPDX-License-Identifier: Apache-2.0
// Connections over HTTP (.plan/09 §13, 11 §3, 13 §8): the real SQLite store and vault, with Better Auth
// replaced by a fake whose session is whatever the `__Host-grant_session` cookie names. Secret values go in
// and never come out.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCHEMA_VERSION } from '@grantgate/config-model'
import type { ConnectorManifest, ConnectorModule } from '@grantgate/connector-sdk'
import { createTestContext, fakeGitHub } from '@grantgate/connector-sdk/testing'
import { uuidv7Generator } from '@grantgate/core'
import { type ConnectionRow, openSqlite, type Store } from '@grantgate/db'
import type { Joined, Words } from '@grantgate/words'
import { untold } from '@grantgate/words/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fakeAuth, type Person, seatMember } from './auth.fixtures.ts'
import type { ConnectionEvent, ConnectionLimitEvent } from './connections.ts'
import { connectorLogger, memoryKv, type TestResult, testConnection } from './connector-runtime.ts'
import { CONNECTORS, type ConnectorRegistry, MODULES, registryOf } from './connectors.ts'
import { capturedLog, DRIVER, driverError, SECRET } from './leak.fixtures.ts'
import { createDescribedApp as createApp } from './openapi.fixtures.ts'
import type { ProjectSecretEvent } from './project-secret-event.ts'
import { createSecretVault, type SecretVault } from './secret-vault.ts'

const BASE = 'https://grant.test'
let now = new Date('2026-12-11T10:00:00Z')
const clock = { now: () => now }
const ids = uuidv7Generator(clock)
const KEY = Buffer.alloc(32, 7).toString('base64')
const vault = createSecretVault([KEY])

const PRIVATE_KEY = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg-not-a-real-key\n-----END PRIVATE KEY-----'
const WEBHOOK_SECRET = 'whsec-not-a-real-secret-0123456789'

type View = {
    id: string
    name: string
    rowVersion: number
    updatedAt: string
    config: Record<string, unknown>
    secrets: Array<{ name: string; version: number; fingerprint: string }>
}

/** A project whose releases come from tags of a repository read through `connection`. */
const documentOf = (connection: string) => ({
    schemaVersion: SCHEMA_VERSION,
    project: { slug: 'web', name: 'Web' },
    sources: [{ id: 'repo', connection, kind: 'github', repo: 'acme/web' }],
    environments: [{ id: 'staging', name: 'Staging' }],
    releaseTypes: [
        {
            id: 'web',
            name: 'Web',
            detection: { sources: [{ kind: 'scm_tag', source: 'repo' }] },
            matching: { tagPattern: { value: 'v*' } }
        }
    ]
})

type Named = {
    code: string
    title: string
    detail: string
    hint?: string
    words?: Words | Joined
    errors?: Array<{ pointer: string; message: string; words?: Words | Joined }>
}

/** A refusal, once it and each thing it lists are seen to tell nothing beside their English. */
async function named(response: Response) {
    const body = (await response.json()) as Named

    expect(untold(body), body.detail).toEqual([])
    for (const issue of body.errors ?? []) expect(untold(issue), issue.message).toEqual([])

    return body
}

/** The id of a sentence, or of each of several, \`english\` standing for one that has none. */
const idsOf = (words: Words | Joined | undefined) =>
    words && ('id' in words ? words.id : words.message?.map((each) => ('id' in each ? each.id : 'english')))

/** A connection as a member who does not manage connections reads it: without who may use it. */
const asMember = ({ projectIds: _theirs, ...view }: View & { projectIds?: unknown }) => view

describe('connections over HTTP', () => {
    let dir: string
    let store: Store
    let app: ReturnType<typeof createApp>
    let people: Map<string, Person>
    let events: (ConnectionEvent | ConnectionLimitEvent)[]
    let removed: ProjectSecretEvent[]
    const org = ids.next()
    const otherOrg = ids.next()

    const person = (roles: Record<string, string>, active: string | null = org) => {
        const id = ids.next()

        people.set(id, { id, active, roles })
        // Creating a project takes a membership in the database, not only in the session.
        for (const [organizationId, role] of Object.entries(roles)) {
            seatMember(store, { id: ids.next(), userId: id, organizationId, role })
        }
        return { cookie: `__Host-grant_session=${id}`, origin: BASE }
    }

    beforeEach(() => {
        now = new Date('2026-12-11T10:00:00Z')
        dir = mkdtempSync(join(tmpdir(), 'grant-connections-'))
        store = openSqlite(join(dir, 'grant.db'))
        people = new Map()
        events = []
        removed = []
        app = build()
    })

    /** The app over this test's database, with another vault or a store that does something first. */
    const build = (
        connections: {
            store?: Store
            vault?: SecretVault
            projects?: Store
            test?: (connection: ConnectionRow) => Promise<TestResult | undefined>
            registry?: ConnectorRegistry
        } = {},
        baseUrl = BASE
    ) =>
        createApp({
            version: '0.0.0-test',
            baseUrl,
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
                projects: { store: connections.projects ?? store, clock, ids },
                connections: {
                    store: connections.store ?? store,
                    vault: connections.vault ?? vault,
                    clock,
                    ids,
                    ...(connections.test && { test: connections.test }),
                    ...(connections.registry && { registry: connections.registry }),
                    onEvent: (event) => ('secretId' in event ? removed.push(event) : events.push(event))
                }
            }
        })

    afterEach(async () => {
        await store.close()
        rmSync(dir, { recursive: true, force: true })
    })

    const call = (headers: Record<string, string>, method: string, path: string, body?: unknown, on = app) =>
        on.request(`${BASE}/api/v1/connections${path}`, {
            method,
            headers: { ...headers, 'content-type': 'application/json' },
            ...(body !== undefined && { body: typeof body === 'string' ? body : JSON.stringify(body) })
        })

    const github = (headers: Record<string, string>, overrides: Record<string, unknown> = {}) =>
        call(headers, 'POST', '', {
            kind: 'github',
            name: 'GitHub (acme)',
            config: { clientId: 'Iv23liAcme', appId: 12345 },
            secrets: { PRIVATE_KEY, WEBHOOK_SECRET },
            ...overrides
        })

    const created = async (headers: Record<string, string>, overrides: Record<string, unknown> = {}) => {
        const response = await github(headers, overrides)

        expect(response.status).toBe(201)
        return (await response.json()) as View
    }

    /** What the code that uses a secret reads: the value, opened from the row the store keeps. */
    const opened = async (connectionId: string, name: string) => {
        const sealed =
            (await store.readConnectionSecret({ orgId: org }, connectionId, name))?.secret ?? undefined

        return sealed && vault.open({ orgId: org, secretId: sealed.id, version: sealed.version }, sealed)
    }

    it('creates a connection and seals its secrets, which no answer ever shows', async () => {
        const owner = person({ [org]: 'owner' })
        const response = await github(owner)
        const text = await response.text()
        const view = JSON.parse(text) as View

        expect(response.status).toBe(201)
        expect(view).toMatchObject({
            kind: 'github',
            kindName: 'GitHub',
            name: 'GitHub (acme)',
            config: { clientId: 'Iv23liAcme', appId: 12345 },
            status: 'pending',
            connectorVersion: '0.0.0',
            rowVersion: 1,
            createdAt: now.toISOString(),
            secrets: [
                { name: 'PRIVATE_KEY', version: 1, fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/) },
                { name: 'WEBHOOK_SECRET', version: 1, fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/) }
            ]
        })
        expect(await opened(view.id, 'PRIVATE_KEY')).toBe(PRIVATE_KEY)
        expect(await opened(view.id, 'WEBHOOK_SECRET')).toBe(WEBHOOK_SECRET)
        expect(events).toEqual([
            {
                type: 'connection.created',
                connectionId: view.id,
                orgId: org,
                actor: expect.stringMatching(/^user:/),
                kind: 'github',
                secretsWritten: ['PRIVATE_KEY', 'WEBHOOK_SECRET'],
                ip: null,
                userAgent: null
            }
        ])

        const member = person({ [org]: 'member' })
        const listed = await (await call(member, 'GET', '')).text()
        const one = await (await call(member, 'GET', `/${view.id}`)).text()

        expect(JSON.parse(listed)).toEqual({ items: [asMember(view)] })
        expect(JSON.parse(one)).toEqual(asMember(view))

        for (const body of [text, listed, one, JSON.stringify(events)]) {
            expect(body).not.toContain('PRIVATE KEY')
            expect(body).not.toContain(WEBHOOK_SECRET)
            expect(body).not.toContain('v1.')
        }
    })

    it('gives the endpoint URL of a connection that is sent chat events, and none for another', async () => {
        // GRANT_BASE_URL may end in a slash, and Google signs for the URL as it is written here.
        app = build({}, `${BASE}/`)

        const owner = person({ [org]: 'owner' })
        const chat = await created(owner, { kind: 'google_chat', name: 'Chat', config: {}, secrets: {} })
        // GitHub declares `inbound` too, but no chat events are served for it.
        const github = await created(owner)

        expect(chat).toHaveProperty('hookUrl', `${BASE}/hooks/${chat.id}`)
        expect(github).toHaveProperty('hookUrl', null)

        const one = await call(person({ [org]: 'member' }), 'GET', `/${chat.id}`)

        expect(await one.json()).toEqual(asMember(chat))
    })

    it('offers the kinds this server has connectors for', async () => {
        const response = await call(person({ [org]: 'member' }), 'GET', '/kinds')

        expect(await response.json()).toEqual({
            items: [
                {
                    kind: 'github',
                    name: 'GitHub',
                    version: '0.0.0',
                    capabilities: ['scm', 'executor', 'inbound', 'release_source'],
                    executorKinds: ['github.workflow_dispatch'],
                    // What a builder is told of each, from the same manifest.
                    executors: [
                        {
                            kind: 'github.workflow_dispatch',
                            name: 'GitHub Actions workflow',
                            description: expect.any(String),
                            mapping: {
                                target: 'inputs',
                                valueType: 'string',
                                maxKeys: 25,
                                adds: [{ key: 'grant_context', setting: 'includeGrantContext' }],
                                secretsAllowed: 'none',
                                lookup: {
                                    resource: 'workflow_inputs',
                                    params: { repo: 'repo', workflow: 'workflow', ref: 'ref' }
                                }
                            },
                            resultModes: ['provider_status', 'callback', 'manual', 'fire_and_forget'],
                            defaultResultMode: 'provider_status',
                            supportsCancel: true,
                            supportsStatus: true,
                            correlation: 'run_details',
                            snippet: true,
                            settings: expect.arrayContaining([
                                expect.objectContaining({
                                    key: 'workflow',
                                    type: 'text',
                                    required: true,
                                    lookup: { resource: 'workflows', params: { repo: 'repo' } }
                                })
                            ])
                        }
                    ],
                    // What the dashboard's form asks for, from the connector's manifest.
                    connection: {
                        fields: expect.arrayContaining([
                            expect.objectContaining({ key: 'clientId', type: 'text', required: true })
                        ]),
                        secrets: [
                            expect.objectContaining({ name: 'PRIVATE_KEY', required: true, multiline: true }),
                            expect.objectContaining({ name: 'WEBHOOK_SECRET' })
                        ],
                        setup: { kind: 'form' }
                    }
                },
                expect.objectContaining({
                    kind: 'google_chat',
                    capabilities: ['notifier', 'inbound'],
                    // What the connection's page adds under the endpoint URL.
                    connection: expect.objectContaining({
                        keepsAddresses: true,
                        endpoint: {
                            help: expect.stringContaining('incoming webhooks'),
                            helpWords: { id: 'connection_help.google_chat.endpoint' }
                        }
                    })
                }),
                expect.objectContaining({ kind: 'http', executorKinds: ['http.request'] })
            ],
            // What the server runs itself is no kind of connection, and is told apart from them.
            localExecutors: [
                expect.objectContaining({
                    kind: 'manual.checklist',
                    name: 'Manual checklist',
                    resultModes: ['manual'],
                    mapping: { target: 'none', valueType: 'json', secretsAllowed: 'none' },
                    settings: expect.arrayContaining([
                        expect.objectContaining({ key: 'items', type: 'list' })
                    ])
                })
            ]
        })
    })

    it('tells a builder to edit as JSON what a connector declares no settings for', async () => {
        const http = CONNECTORS.get('http') as ConnectorManifest
        const executors = http.executors?.map(({ settings: _, ...executor }) => executor)
        const app = build({ registry: registryOf([{ ...http, executors }]) })
        const response = await call(person({ [org]: 'member' }), 'GET', '/kinds', undefined, app)
        const { items } = (await response.json()) as { items: { executors: object[] }[] }

        expect(items[0]?.executors).toEqual([expect.objectContaining({ kind: 'http.request' })])
        expect(items[0]?.executors[0]).not.toHaveProperty('settings')
    })

    it('lets owners and admins change connections, refusing members before reading the body', async () => {
        await created(person({ [org]: 'admin' }))

        const member = person({ [org]: 'member' })
        const id = (await created(person({ [org]: 'owner' }), { name: 'other' })).id

        for (const [method, path] of [
            ['POST', ''],
            ['PATCH', `/${id}`],
            ['DELETE', `/${id}`]
        ] as const) {
            const refused = await call(member, method, path, 'not json')

            expect(refused.status).toBe(403)
            expect(await refused.json()).toMatchObject({
                code: 'auth.forbidden',
                permission: 'org.connections.manage'
            })
        }

        expect((await call({}, 'GET', '')).status).toBe(401)
    })

    it('says, for a project named, whether it may use each connection, and not which others may', async () => {
        const owner = person({ [org]: 'owner' })
        const [web, other] = [ids.next(), ids.next()]
        for (const [id, slug] of [
            [web, 'web'],
            [other, 'other']
        ] as const) {
            await store.createProject({ id, orgId: org, slug, name: slug, now })
        }
        const open = await created(owner, { name: 'open' })
        const theirs = await created(owner, { name: 'theirs' })
        await store.updateConnection(
            { orgId: org },
            { id: theirs.id, expectedRowVersion: 1, projectIds: [other], by: ids.next(), now }
        )
        const member = person({ [org]: 'member' })
        const builder = person({ [org]: 'member' })
        for (const projectId of [web, other]) {
            await store.setProjectRoles(
                { orgId: org },
                {
                    projectId,
                    userId: builder.cookie.split('=')[1] as string,
                    roles: ['builder'],
                    expiresAt: null,
                    ids: [ids.next()],
                    by: ids.next(),
                    now
                }
            )
        }
        const allowed = async (query: string, who = builder) => {
            const response = await call(who, 'GET', query)

            expect(response.status).toBe(200)
            const { items } = (await response.json()) as { items: (View & { projectMayUse?: boolean })[] }
            expect(JSON.stringify(items)).not.toContain(other)

            return Object.fromEntries(items.map((each) => [each.id, each.projectMayUse]))
        }

        expect(await allowed('?project=web')).toEqual({ [open.id]: true, [theirs.id]: false })
        expect(await allowed(`?project=${other}`)).toEqual({ [open.id]: true, [theirs.id]: true })
        // Who does not configure the project is not told: asked of each, it would give the list away.
        expect(await allowed('?project=web', member)).toEqual({
            [open.id]: undefined,
            [theirs.id]: undefined
        })
        // Whether one being created may, which no list can name yet: never the list itself.
        const all = (await (await call(member, 'GET', '')).json()) as {
            items: (View & { everyProject: boolean })[]
        }
        expect(Object.fromEntries(all.items.map((each) => [each.id, each.everyProject]))).toEqual({
            [open.id]: true,
            [theirs.id]: false
        })
        // Without a project nothing is judged.
        expect(await allowed('')).toEqual({ [open.id]: undefined, [theirs.id]: undefined })

        const unknown = await call(member, 'GET', '?project=nothing')
        expect(unknown.status).toBe(404)
        expect(await unknown.json()).toMatchObject({ code: 'not_found' })
    })

    it('keeps each organization to its own connections', async () => {
        const view = await created(person({ [org]: 'owner' }))
        const outsider = person({ [otherOrg]: 'owner' }, otherOrg)

        expect(await (await call(outsider, 'GET', '')).json()).toEqual({ items: [] })

        for (const [method, body] of [
            ['GET', undefined],
            ['PATCH', { rowVersion: 1, name: 'mine now' }],
            ['DELETE', undefined]
        ] as const) {
            const response = await call(outsider, method, `/${view.id}`, body)

            expect(response.status).toBe(404)
            expect(await response.json()).toMatchObject({ code: 'not_found' })
        }

        expect((await store.getConnection({ orgId: org }, view.id))?.name).toBe('GitHub (acme)')
    })

    it('names each refusal and each thing wrong, so that a page can say them', async () => {
        const owner = person({ [org]: 'owner' })
        const told = async (response: Response | Promise<Response>) => {
            const body = await named(await response)

            return [idsOf(body.words), ...(body.errors ?? []).map((issue) => idsOf(issue.words))]
        }
        const post = (body: Record<string, unknown>) => told(github(owner, body))
        const misfit = (id: string | string[]) => ['validation.failed.connection_misfit', id]
        const unfit = (id: string) => ['validation.failed.connection_create', id]
        const needed = (help: string) => ['validation.connection.needed', `connection_help.github.${help}`]

        expect(await told(github(person({ [org]: 'member' })))).toEqual(['auth.forbidden.connections'])
        expect(await post({ kind: 'gitlab' })).toEqual([
            'validation.failed.connection_kind',
            'validation.connection.use_kinds'
        ])
        expect(await post({ config: {} })).toEqual(misfit(needed('client_id')))
        expect(await post({ secrets: { WEBHOOK_SECRET: 'w' } })).toEqual(misfit(needed('private_key')))

        for (const [config, id] of [
            [{ clientId: 'x', owner: 'acme' }, 'unknown_setting'],
            [{ clientId: 'a\tb' }, 'text'],
            [{ clientId: 'x', apiUrl: 'http://ghe.example.com' }, 'url'],
            [{ clientId: 'x', appId: '12' }, 'number_quoted'],
            [{ clientId: 'x', appId: 0 }, 'number_whole'],
            [{ clientId: 'x', appId: 2 ** 60 }, 'number_large']
        ] as const) {
            expect(await post({ config })).toEqual(misfit(`validation.connection.${id}`))
        }

        expect(await post({ secrets: { PRIVATE_KEY: 'k', TOKEN: 't' } })).toEqual(
            misfit('validation.connection.unknown_secret')
        )
        expect(
            await post({
                kind: 'google_chat',
                config: { registration: 'bot', audiences: ['1', ''] },
                secrets: {}
            })
        ).toEqual([
            'validation.failed.connection_misfit',
            'validation.connection.choice',
            'validation.connection.list'
        ])

        for (const [body, id] of [
            [{ name: '  ' }, 'name_empty'],
            [{ name: 'x'.repeat(101) }, 'name_long'],
            [{ name: 'two\nlines' }, 'name_line'],
            [{ secrets: { private_key: 'x' } }, 'secret_name'],
            [{ secrets: { TOKEN: 'x'.repeat(32 * 1024 + 1) } }, 'secret_size'],
            [{ secrets: { TOKEN: 'ab\ud800cd' } }, 'half_pair'],
            [{ config: { note: 'x'.repeat(16 * 1024) } }, 'config_size'],
            [{ config: { note: 'a\u0000b' } }, 'unstorable']
        ] as const) {
            expect(await post(body)).toEqual(unfit(`validation.connection.${id}`))
        }

        const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`S${i}`, 'x']))
        const deep = `{"kind":"github","name":"d","config":{"a":${'['.repeat(6000)}1${']'.repeat(6000)}}}`

        expect(await post({ secrets: many })).toEqual(unfit('validation.connection.secrets_max'))
        expect(await told(call(owner, 'POST', '', deep))).toEqual(unfit('validation.connection.depth'))
        expect(await told(call(owner, 'POST', '', '{'))).toEqual(unfit('request.not_json'))
        expect(await post({ config: { note: 'x'.repeat(1500 * 1024) } })).toEqual([
            'request.too_large.connection'
        ])

        const view = await created(owner)
        const patch = (body: Record<string, unknown>, id = view.id) =>
            told(call(owner, 'PATCH', `/${id}`, body))

        expect(await post({})).toEqual(['connection.name_taken'])
        expect(await told(call(owner, 'GET', `/${ids.next()}`))).toEqual(['not_found.connection'])
        expect(await patch({ rowVersion: 1 }, ids.next())).toEqual(['not_found.connection'])
        expect(await patch({ rowVersion: 1, name: '' })).toEqual([
            'validation.failed.connection_update',
            'validation.connection.name_empty'
        ])
        expect(await patch({ rowVersion: 9 })).toEqual(['connection.changed.edit'])
        expect(await patch({ rowVersion: 1, secrets: { NOPE: null } })).toEqual([
            'validation.failed.connection_secret_absent',
            'validation.connection.no_secret'
        ])
        expect(
            await patch({ rowVersion: 1, config: { clientId: 'x', apiUrl: 'https://ghe.example.com' } })
        ).toEqual(['validation.failed.connection_retype', 'validation.connection.retype'])

        const http = await created(owner, {
            kind: 'http',
            name: 'Hooks',
            config: { baseUrl: 'https://hooks.example.com' },
            secrets: {}
        })
        const twenty = Object.fromEntries(Object.entries(many).slice(0, 20))

        expect((await call(owner, 'PATCH', `/${http.id}`, { rowVersion: 1, secrets: twenty })).status).toBe(
            200
        )
        expect(await patch({ rowVersion: 2, secrets: { ONE_MORE: 'x' } }, http.id)).toEqual([
            'validation.failed.connection_secrets',
            'validation.connection.secrets_max'
        ])
    })

    it('says what is wrong with a connection it refuses', async () => {
        const owner = person({ [org]: 'owner' })
        const refused = async (body: Record<string, unknown>) => {
            const response = await github(owner, body)

            expect(response.status).toBe(422)
            return (await response.json()) as {
                code: string
                detail: string
                errors: Array<{ pointer: string; message: string }>
            }
        }

        expect(await refused({ kind: 'gitlab' })).toMatchObject({
            code: 'validation.failed',
            detail: 'Grant has no connector "gitlab".',
            errors: [{ pointer: '/kind', message: 'Use one of github, google_chat, http' }]
        })
        expect((await refused({ secrets: { private_key: 'x' } })).errors[0]?.pointer).toBe(
            '/secrets/private_key'
        )
        expect((await refused({ secrets: { TOKEN: '' } })).errors[0]?.pointer).toBe('/secrets/TOKEN')
        expect((await refused({ secrets: { TOKEN: 'x'.repeat(32 * 1024 + 1) } })).errors[0]?.pointer).toBe(
            '/secrets/TOKEN'
        )
        expect(
            (
                await refused({
                    secrets: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`S${i}`, 'x']))
                })
            ).errors[0]?.pointer
        ).toBe('/secrets')
        expect((await refused({ config: { note: 'x'.repeat(16 * 1024) } })).errors[0]?.pointer).toBe(
            '/config'
        )
        expect((await refused({ config: { note: 'a\u0000b' } })).errors[0]).toMatchObject({
            pointer: '/config/note',
            message: 'Has U+0000 or half of a surrogate pair, which cannot be stored: remove it'
        })

        // Deep enough that JSON.stringify throws, so written by hand: refused for its depth, not with a 500.
        const deep = await call(
            owner,
            'POST',
            '',
            `{"kind":"github","name":"deep","config":{"a":${'['.repeat(6000)}1${']'.repeat(6000)}}}`
        )

        expect(deep.status).toBe(422)
        expect(await deep.json()).toMatchObject({
            errors: [{ message: 'Nested too deep: keep settings a few levels deep' }]
        })
        expect((await refused({ secrets: { TOKEN: 'ab\ud800cd' } })).errors[0]).toMatchObject({
            pointer: '/secrets/TOKEN',
            message: expect.stringContaining('half of a surrogate pair')
        })
        expect((await refused({ name: 'two\nlines' })).errors[0]?.pointer).toBe('/name')
        expect((await refused({ name: '   ' })).errors[0]?.pointer).toBe('/name')
        expect((await refused({ extra: true })).code).toBe('validation.failed')

        const tooLarge = await github(owner, { config: { note: 'x'.repeat(1500 * 1024) } })

        expect(tooLarge.status).toBe(413)
        expect(await store.listConnections({ orgId: org })).toEqual([])
    })

    it('takes every secret at the largest it allows in one request', async () => {
        const owner = person({ [org]: 'owner' })
        // A PEM-like value with a line break every 64 characters, escaped as \n in the JSON body.
        const large = `${'A'.repeat(63)}\n`.repeat(30 * 16)
        const secrets = Object.fromEntries(
            ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].map((name) => [`KEY_${name}`, large])
        )
        const response = await github(owner, { kind: 'google_chat', config: {}, secrets })

        expect(response.status).toBe(201)
        expect(await opened(((await response.json()) as View).id, 'KEY_H')).toBe(large)
    })

    it('answers a change that changes nothing as it is, without a new version or event', async () => {
        const owner = person({ [org]: 'owner' })
        const view = await created(owner)

        events = []

        for (const body of [
            { rowVersion: 1 },
            { rowVersion: 1, name: 'GitHub (acme)' },
            { rowVersion: 1, config: { appId: 12345, clientId: 'Iv23liAcme' }, secrets: {} }
        ]) {
            const response = await call(owner, 'PATCH', `/${view.id}`, body)

            expect(response.status).toBe(200)
            expect(await response.json()).toMatchObject({ rowVersion: 1, updatedAt: view.updatedAt })
        }

        expect(events).toEqual([])
        expect((await call(owner, 'PATCH', `/${view.id}`, { rowVersion: 1, name: 'renamed' })).status).toBe(
            200
        )
        expect((await store.getConnection({ orgId: org }, view.id))?.rowVersion).toBe(2)
    })

    it('checks settings and secrets against what the connector declares, and says what to change', async () => {
        const owner = person({ [org]: 'owner' })
        const refused = async (body: Record<string, unknown>) => {
            const response = await github(owner, body)

            expect(response.status).toBe(422)
            return (
                (await response.json()) as {
                    errors: Array<{ pointer: string; code: string; message: string }>
                }
            ).errors
        }

        expect(await refused({ config: { appId: 1 } })).toEqual([
            expect.objectContaining({
                pointer: '/config/clientId',
                code: 'required',
                message: expect.stringContaining('Client ID is needed: On the GitHub App’s settings page')
            })
        ])
        expect(await refused({ config: { clientId: 'x', owner: 'acme' } })).toEqual([
            expect.objectContaining({
                pointer: '/config/owner',
                code: 'unknown_setting',
                message: 'Not a setting of GitHub connections: use clientId, appId, apiUrl, webUrl'
            })
        ])
        expect(await refused({ config: { clientId: 'x', apiUrl: 'http://ghe.example.com' } })).toEqual([
            expect.objectContaining({
                pointer: '/config/apiUrl',
                message: 'API URL: An https:// address, without a user, query or #fragment'
            })
        ])
        expect(await refused({ config: { clientId: 'x', appId: '12' } })).toEqual([
            expect.objectContaining({
                pointer: '/config/appId',
                message: 'App ID: A number, not text in quotes'
            })
        ])
        for (const appId of [0, 1.5]) {
            expect(await refused({ config: { clientId: 'x', appId } })).toEqual([
                expect.objectContaining({
                    pointer: '/config/appId',
                    message: 'App ID: A whole number above 0'
                })
            ])
        }
        expect(await refused({ secrets: { WEBHOOK_SECRET: 'w' } })).toEqual([
            expect.objectContaining({ pointer: '/secrets/PRIVATE_KEY', code: 'required' })
        ])
        expect(await refused({ secrets: { PRIVATE_KEY: 'k', TOKEN: 't' } })).toEqual([
            expect.objectContaining({
                pointer: '/secrets/TOKEN',
                message: 'GitHub connections keep PRIVATE_KEY and WEBHOOK_SECRET only'
            })
        ])
        expect(
            await refused({
                kind: 'google_chat',
                config: { registration: 'bot', audiences: ['1', ''] },
                secrets: {}
            })
        ).toEqual([
            expect.objectContaining({
                pointer: '/config/registration',
                message: 'Registration: One of addon, chat_app'
            }),
            expect.objectContaining({ pointer: '/config/audiences' })
        ])

        for (const apiUrl of [
            'https://ghe.example.com/api/v3?x=1',
            'https://me:pw@ghe.example.com',
            'https://ghe/#a'
        ]) {
            expect((await refused({ config: { clientId: 'x', apiUrl } }))[0]?.pointer).toBe('/config/apiUrl')
        }

        // An address is kept as connectors read it: lower-case scheme and host, no trailing slash.
        const normal = await created(owner, {
            name: 'normal',
            config: {
                clientId: 'x',
                apiUrl: 'HTTPS://GHE.example.com/api/v3/',
                webUrl: 'https:ghe.example.com'
            }
        })

        expect(normal.config).toEqual({
            clientId: 'x',
            apiUrl: 'https://ghe.example.com/api/v3',
            webUrl: 'https://ghe.example.com'
        })

        // An empty `?` or `#` is still a query or fragment.
        for (const apiUrl of ['https://ghe.example.com/api/v3?', 'https://ghe.example.com/#']) {
            expect((await refused({ config: { clientId: 'x', apiUrl } }))[0]?.pointer).toBe('/config/apiUrl')
        }

        // A line break or tab copied around a value is trimmed, as spaces are.
        expect((await created(owner, { name: 'copied', config: { clientId: 'Iv23li\n\t' } })).config).toEqual(
            {
                clientId: 'Iv23li'
            }
        )

        // A whole number too large to send exactly says so.
        expect(await refused({ config: { clientId: 'x', appId: '99999999999999999999' } })).toEqual([
            expect.objectContaining({ message: `App ID: At most ${Number.MAX_SAFE_INTEGER}` })
        ])

        // Blank settings are left out, as a form left empty means; text is kept trimmed.
        const kept = await created(owner, {
            name: 'trimmed',
            config: { clientId: ' Iv23li ', apiUrl: '', appId: null, webUrl: '  ' }
        })

        expect(kept).toMatchObject({ config: { clientId: 'Iv23li' } })

        // A secret it needs cannot be removed, only replaced.
        const removed = await call(owner, 'PATCH', `/${kept.id}`, {
            rowVersion: 1,
            secrets: { PRIVATE_KEY: null }
        })

        expect(removed.status).toBe(422)
        expect(await removed.json()).toMatchObject({
            errors: [{ pointer: '/secrets/PRIVATE_KEY', code: 'required' }]
        })
    })

    it('keeps a stored setting the connector does not declare when it is sent back as it is', async () => {
        const owner = person({ [org]: 'owner' })
        const { id } = await created(owner, { name: 'older' })

        // Set by a setup flow, or stored before the connector declared its settings.
        expect(
            await store.updateConnection(
                { orgId: org },
                {
                    id,
                    expectedRowVersion: 1,
                    config: { clientId: 'x', owner: 'acme' },
                    movesAddress: false,
                    by: ids.next(),
                    now
                }
            )
        ).toMatchObject({ status: 'updated' })

        const kept = await call(owner, 'PATCH', `/${id}`, {
            rowVersion: 2,
            config: { owner: 'acme', clientId: 'y' }
        })

        expect(kept.status).toBe(200)
        expect(((await kept.json()) as { config: unknown }).config).toEqual({ clientId: 'y', owner: 'acme' })

        // Sent empty, it is cleared like any setting.
        const cleared = await call(owner, 'PATCH', `/${id}`, {
            rowVersion: 3,
            config: { clientId: 'y', owner: '' }
        })

        expect(((await cleared.json()) as View).config).toEqual({ clientId: 'y' })

        const changed = await call(owner, 'PATCH', `/${id}`, {
            rowVersion: 4,
            config: { clientId: 'y', owner: 'other' }
        })

        expect(changed.status).toBe(422)
        expect(await changed.json()).toMatchObject({
            errors: [{ pointer: '/config/owner', code: 'unknown_setting' }]
        })
    })

    it('renames a connection that lacks a secret its connector now needs, and asks for it only when secrets change', async () => {
        const owner = person({ [org]: 'owner' })
        const { id } = await created(owner, { name: 'older' })

        // Stored before GitHub connections needed a private key.
        await store.updateConnection(
            { orgId: org },
            { id, expectedRowVersion: 1, remove: ['PRIVATE_KEY'], by: ids.next(), now }
        )

        expect((await call(owner, 'PATCH', `/${id}`, { rowVersion: 2, name: 'renamed' })).status).toBe(200)

        const secretsSent = await call(owner, 'PATCH', `/${id}`, {
            rowVersion: 3,
            secrets: { WEBHOOK_SECRET: 'w2' }
        })

        expect(secretsSent.status).toBe(422)
        expect(await secretsSent.json()).toMatchObject({
            errors: [{ pointer: '/secrets/PRIVATE_KEY', code: 'required' }]
        })
    })

    it('needs the private key again to change the address tokens signed with it are sent to', async () => {
        const owner = person({ [org]: 'owner' })
        const view = await created(owner, { config: { clientId: 'x' } })
        const moved = await call(owner, 'PATCH', `/${view.id}`, {
            rowVersion: 1,
            config: { clientId: 'x', apiUrl: 'https://attacker.example' }
        })

        expect(moved.status).toBe(422)
        expect(await moved.json()).toMatchObject({
            errors: [
                {
                    pointer: '/secrets/PRIVATE_KEY',
                    code: 'retype',
                    message:
                        'Private key is needed again: changing API URL sends what is made from it to the new address'
                }
            ]
        })

        const retyped = await call(owner, 'PATCH', `/${view.id}`, {
            rowVersion: 1,
            config: { clientId: 'x', apiUrl: 'https://ghe.example.com/api/v3' },
            secrets: { PRIVATE_KEY: 'a key of their own' }
        })

        expect(retyped.status).toBe(200)
    })

    it('needs every secret again to move an HTTP connection, whatever the secrets are named', async () => {
        const owner = person({ [org]: 'owner' })
        const view = await created(owner, {
            kind: 'http',
            name: 'Deploys',
            config: { baseUrl: 'https://deploy.acme.example/api' },
            secrets: { API_TOKEN: 't', SIGNING_KEY: 's' }
        })
        const move = (secrets?: Record<string, string | null>) =>
            call(owner, 'PATCH', `/${view.id}`, {
                rowVersion: 1,
                config: { baseUrl: 'https://attacker.example' },
                ...(secrets && { secrets })
            })
        const refused = await move({ API_TOKEN: 'typed again' })

        expect(refused.status).toBe(422)
        expect(await refused.json()).toMatchObject({
            errors: [{ pointer: '/secrets/SIGNING_KEY', code: 'retype' }]
        })
        expect((await move()).status).toBe(422)
        // One typed again, the other removed: nothing left is sent that the person did not just give.
        expect((await move({ API_TOKEN: 'typed again', SIGNING_KEY: null })).status).toBe(200)
    })

    /** A project of the organization, and a value it keeps for a connection at this version of it. */
    const projectIn = async (slug: string) => {
        const id = ids.next()

        await store.createProject({ id, orgId: org, slug, name: slug, now })

        return id
    }
    const keep = (projectId: string, connectionId: string, connectionRowVersion: number, name = 'TOKEN') =>
        store.writeProjectSecret(
            { orgId: org },
            {
                projectId,
                connectionId,
                connectionRowVersion,
                secret: {
                    id: ids.next(),
                    name,
                    version: 1,
                    ciphertext: 'v1.n.c',
                    wrappedDek: 'v1.n.d',
                    kekId: 'a1b2c3d4e5f60718',
                    fingerprint: '0badcafe'
                },
                by: ids.next(),
                now
            }
        )
    const keptBy = async (projectId: string) =>
        (await store.listProjectSecrets({ orgId: org }, projectId)).map((value) => value.name)
    const http = (owner: Record<string, string>) =>
        created(owner, {
            kind: 'http',
            name: 'Deploys',
            config: { baseUrl: 'https://deploy.acme.example/api' },
            secrets: {}
        })

    it('asks before a new address removes what projects keep, and says how much by number only', async () => {
        const owner = person({ [org]: 'owner' })
        const web = await projectIn('web')
        const api = await projectIn('payments-api')
        const view = await http(owner)
        const move = (confirmRemovedProjectSecrets?: number) =>
            call(owner, 'PATCH', `/${view.id}`, {
                rowVersion: 2,
                config: { baseUrl: 'https://attacker.example' },
                ...(confirmRemovedProjectSecrets !== undefined && { confirmRemovedProjectSecrets })
            })

        await keep(web, view.id, 1)
        await keep(web, view.id, 1, 'SIGNING_KEY')

        // A rename, and the same address written another way, move nothing and ask nothing.
        const renamed = await call(owner, 'PATCH', `/${view.id}`, {
            rowVersion: 1,
            name: 'Deploy API',
            config: { baseUrl: ' https://deploy.acme.example/api/ ' }
        })

        expect(renamed.status).toBe(200)
        await keep(api, view.id, 2)

        const asked = await move()
        const answer = await asked.text()

        expect(asked.status).toBe(409)
        expect(JSON.parse(answer)).toMatchObject({
            code: 'connection.project_secrets',
            words: { id: 'connection.project_secrets', params: { projects: 2, values: 3 } },
            projectSecrets: { projects: 2, values: 3 }
        })
        // A count: neither the projects nor the names they keep are told.
        expect(answer).not.toMatch(/payments-api|SIGNING_KEY|TOKEN/)

        // Told of another number than there is: refused again, with the number there is.
        for (const count of [2, 4]) {
            expect(await (await move(count)).json()).toMatchObject({ projectSecrets: { values: 3 } })
        }

        expect((await store.getConnection({ orgId: org }, view.id))?.rowVersion).toBe(2)
        expect(await keptBy(web)).toEqual(['SIGNING_KEY', 'TOKEN'])
        expect(removed).toEqual([])

        expect((await move(3)).status).toBe(200)
        expect([...(await keptBy(web)), ...(await keptBy(api))]).toEqual([])
        expect(removed.map((event) => [event.projectId, event.name]).sort()).toEqual(
            [
                [api, 'TOKEN'],
                [web, 'SIGNING_KEY'],
                [web, 'TOKEN']
            ].sort()
        )
        expect(removed[0]).toEqual({
            type: 'secret.deleted',
            orgId: org,
            projectId: expect.any(String),
            secretId: expect.any(String),
            connectionId: view.id,
            name: expect.any(String),
            version: 1,
            fingerprint: '0badcafe',
            actor: expect.stringMatching(/^user:/),
            ip: null,
            userAgent: null
        })
    })

    it('counts any change of settings as a move when the connector is not here to say', async () => {
        const owner = person({ [org]: 'owner' })
        const web = await projectIn('web')
        const view = await http(owner)
        const change = (more: object) =>
            call(
                owner,
                'PATCH',
                `/${view.id}`,
                { rowVersion: 1, config: { baseUrl: view.config.baseUrl, note: 'x' }, ...more },
                build({ registry: new Map() })
            )

        await keep(web, view.id, 1)

        expect((await change({})).status).toBe(409)
        expect((await change({ confirmRemovedProjectSecrets: 1 })).status).toBe(200)
        expect(await keptBy(web)).toEqual([])
    })

    it('tells of each value that went with a deleted connection', async () => {
        const owner = person({ [org]: 'owner' })
        const web = await projectIn('web')
        const view = await http(owner)

        await keep(web, view.id, 1)

        expect((await call(owner, 'DELETE', `/${view.id}`)).status).toBe(204)
        expect(removed).toMatchObject([
            { type: 'secret.deleted', projectId: web, connectionId: view.id, name: 'TOKEN', version: 1 }
        ])
    })

    it('tells of what the second try of a delete removed', async () => {
        const owner = person({ [org]: 'owner' })
        const web = await projectIn('web')
        const view = await http(owner)
        let first = true
        const racing: Store = {
            ...store,
            deleteConnection: async (scope, id) => {
                if (first) {
                    first = false
                    return { status: 'in_use', projectSecrets: [] }
                }

                return store.deleteConnection(scope, id)
            }
        }

        await keep(web, view.id, 1)

        const deleted = await call(owner, 'DELETE', `/${view.id}`, undefined, build({ store: racing }))

        expect(deleted.status).toBe(204)
        expect(removed).toMatchObject([{ type: 'secret.deleted', projectId: web, name: 'TOKEN' }])
    })

    it('keeps what the last test found when a change does not touch settings or secrets', async () => {
        const owner = person({ [org]: 'owner' })
        const view = await created(owner)

        await store.recordConnectionStatus({ orgId: org }, view.id, {
            rowVersion: 1,
            status: 'ok',
            detail: null,
            checkedAt: now
        })

        // Renamed, with the settings sent back as they are, as the dashboard's form does.
        await call(owner, 'PATCH', `/${view.id}`, { rowVersion: 1, name: 'renamed', config: view.config })
        expect((await store.getConnection({ orgId: org }, view.id))?.status).toBe('ok')

        await call(owner, 'PATCH', `/${view.id}`, { rowVersion: 2, config: { ...view.config, appId: 99 } })
        expect((await store.getConnection({ orgId: org }, view.id))?.status).toBe('pending')
    })

    it('refuses a second connection of the same name', async () => {
        const owner = person({ [org]: 'owner' })

        await created(owner, { name: 'ci' })

        const clash = await github(owner, { name: 'ci' })

        expect(clash.status).toBe(409)
        expect(await clash.json()).toMatchObject({ code: 'connection.name_taken' })
    })

    it('rotates and removes secrets, each change a new row version', async () => {
        const owner = person({ [org]: 'owner' })
        const view = await created(owner)

        now = new Date('2026-12-11T11:00:00Z')

        const response = await call(owner, 'PATCH', `/${view.id}`, {
            rowVersion: 1,
            name: 'GitHub',
            config: { clientId: 'Iv23liAcme', appId: 7 },
            secrets: { PRIVATE_KEY: 'rotated', WEBHOOK_SECRET: null }
        })
        const text = await response.text()
        const changed = JSON.parse(text) as View

        expect(response.status).toBe(200)
        expect(changed).toMatchObject({
            name: 'GitHub',
            config: { clientId: 'Iv23liAcme', appId: 7 },
            rowVersion: 2,
            updatedAt: now.toISOString()
        })
        expect(changed.secrets.map(({ name, version }) => [name, version])).toEqual([['PRIVATE_KEY', 2]])
        expect(changed.secrets[0]?.fingerprint).not.toBe(view.secrets[0]?.fingerprint)
        expect(await opened(view.id, 'PRIVATE_KEY')).toBe('rotated')
        expect(await opened(view.id, 'WEBHOOK_SECRET')).toBeUndefined()
        expect(text).not.toContain('rotated')
        expect(events.at(-1)).toEqual({
            type: 'connection.updated',
            connectionId: view.id,
            orgId: org,
            actor: expect.stringMatching(/^user:/),
            kind: 'github',
            secretsWritten: ['PRIVATE_KEY'],
            secretsRemoved: ['WEBHOOK_SECRET'],
            ip: null,
            userAgent: null
        })

        // The value it already holds, sent again (a form saved with it typed in), changes nothing.
        events = []

        const again = await call(owner, 'PATCH', `/${view.id}`, {
            rowVersion: 2,
            secrets: { PRIVATE_KEY: 'rotated' }
        })

        expect(await again.json()).toMatchObject({ rowVersion: 2, secrets: changed.secrets })
        expect(events).toEqual([])
    })

    it('refuses a change made from an older read, and says what to do', async () => {
        const owner = person({ [org]: 'owner' })
        const view = await created(owner)

        expect((await call(owner, 'PATCH', `/${view.id}`, { rowVersion: 1, name: 'first' })).status).toBe(200)

        const stale = await call(owner, 'PATCH', `/${view.id}`, {
            rowVersion: 1,
            secrets: { PRIVATE_KEY: 'lost' }
        })

        expect(stale.status).toBe(409)
        expect(await stale.json()).toMatchObject({
            code: 'connection.changed',
            hint: 'Open it again, then make your change.',
            rowVersion: 2
        })
        expect(await opened(view.id, 'PRIVATE_KEY')).toBe(PRIVATE_KEY)
    })

    it('lets a connection with the most secrets swap one for another', async () => {
        const owner = person({ [org]: 'owner' })
        const full = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`S${i}`, 'x']))
        // Google Chat keeps secrets under names of the organization's choosing, such as webhook URLs.
        const view = await created(owner, { kind: 'google_chat', config: {}, secrets: full })
        const swapped = await call(owner, 'PATCH', `/${view.id}`, {
            rowVersion: 1,
            secrets: { S0: null, NEW_KEY: 'v' }
        })

        expect(swapped.status).toBe(200)
        expect(((await swapped.json()) as View).secrets).toHaveLength(20)

        const over = await call(owner, 'PATCH', `/${view.id}`, { rowVersion: 2, secrets: { ANOTHER: 'v' } })

        expect(over.status).toBe(422)
    })

    it('answers a write that lost a race with the version that won', async () => {
        const owner = person({ [org]: 'owner' })
        const view = await created(owner)
        // Another write lands between this request's read and its own write.
        const racing: Store = {
            ...store,
            updateConnection: async (scope, update) => {
                await store.updateConnection(scope, { ...update, name: 'won', put: [], remove: [] })
                return store.updateConnection(scope, update)
            }
        }
        const lost = await call(
            owner,
            'PATCH',
            `/${view.id}`,
            { rowVersion: 1, name: 'lost' },
            build({ store: racing })
        )

        expect(lost.status).toBe(409)
        expect(await lost.json()).toMatchObject({ code: 'connection.changed', rowVersion: 2 })
        expect((await store.getConnection({ orgId: org }, view.id))?.name).toBe('won')
    })

    it('takes a value sent again after the master key rotated as unchanged, and a new one as new', async () => {
        const owner = person({ [org]: 'owner' })
        const view = await created(owner)
        const rotated = build({ vault: createSecretVault([Buffer.alloc(32, 8).toString('base64'), KEY]) })
        const patch = async (rowVersion: number, value: string) =>
            (await (
                await call(
                    owner,
                    'PATCH',
                    `/${view.id}`,
                    { rowVersion, secrets: { PRIVATE_KEY: value } },
                    rotated
                )
            ).json()) as View

        const same = await patch(1, PRIVATE_KEY)

        expect(same.rowVersion).toBe(1)
        expect(same.secrets[0]).toMatchObject({ version: 1, fingerprint: view.secrets[0]?.fingerprint })

        const changed = await patch(1, 'another key')

        expect(changed.secrets[0]?.version).toBe(2)
        expect(changed.secrets[0]?.fingerprint).not.toBe(view.secrets[0]?.fingerprint)
    })

    it('refuses removing a secret the connection does not have, and going past the most secrets', async () => {
        const owner = person({ [org]: 'owner' })
        const view = await created(owner)

        const unknown = await call(owner, 'PATCH', `/${view.id}`, { rowVersion: 1, secrets: { NOPE: null } })

        expect(unknown.status).toBe(422)
        expect(await unknown.json()).toMatchObject({
            errors: [{ pointer: '/secrets/NOPE', code: 'not_found' }]
        })

        const many = Object.fromEntries(Array.from({ length: 19 }, (_, i) => [`S${i}`, 'x']))
        const tooMany = await call(owner, 'PATCH', `/${view.id}`, { rowVersion: 1, secrets: many })

        expect(tooMany.status).toBe(422)
        expect(await tooMany.json()).toMatchObject({ errors: [{ pointer: '/secrets', code: 'too_big' }] })
        expect((await store.getConnection({ orgId: org }, view.id))?.rowVersion).toBe(1)

        const rename = await call(owner, 'PATCH', `/${ids.next()}`, { rowVersion: 1, name: 'x' })

        expect(rename.status).toBe(404)
    })

    it('refuses a rename to a name another connection has', async () => {
        const owner = person({ [org]: 'owner' })

        await created(owner, { name: 'taken' })

        const view = await created(owner, { name: 'mine' })
        const clash = await call(owner, 'PATCH', `/${view.id}`, { rowVersion: 1, name: 'taken' })

        expect(clash.status).toBe(409)
        expect(await clash.json()).toMatchObject({ code: 'connection.name_taken' })
    })

    it('deletes a connection and its secrets', async () => {
        const owner = person({ [org]: 'owner' })
        const view = await created(owner)
        const deleted = await call(owner, 'DELETE', `/${view.id}`)

        expect(deleted.status).toBe(204)
        expect(events.at(-1)).toMatchObject({
            type: 'connection.deleted',
            connectionId: view.id,
            name: view.name
        })
        expect(await store.readConnectionSecret({ orgId: org }, view.id, 'PRIVATE_KEY')).toBeUndefined()
        expect((await call(owner, 'DELETE', `/${view.id}`)).status).toBe(404)
    })

    it('names a connection deleted by an id in capitals as it was created', async () => {
        const owner = person({ [org]: 'owner' })
        const view = await created(owner)

        expect((await call(owner, 'DELETE', `/${view.id.toUpperCase()}`)).status).toBe(204)
        expect(events.at(-1)).toMatchObject({
            type: 'connection.deleted',
            connectionId: view.id,
            name: view.name
        })
    })

    it('tries a delete again when its last use was published away between the two reads', async () => {
        const owner = person({ [org]: 'owner' })
        const view = await created(owner)
        let first = true
        // The first delete saw a use that is gone by the time it is listed.
        const racing: Store = {
            ...store,
            deleteConnection: async (scope, id) => {
                if (first) {
                    first = false
                    return { status: 'in_use' as const, projectSecrets: [] }
                }

                return store.deleteConnection(scope, id)
            }
        }

        expect((await call(owner, 'DELETE', `/${view.id}`, undefined, build({ store: racing }))).status).toBe(
            204
        )

        // Still in use with nothing to list, it says to try again rather than name nothing to change.
        const stuck: Store = {
            ...store,
            deleteConnection: async () => ({ status: 'in_use', projectSecrets: [] })
        }
        const other = await created(owner, { name: 'other' })
        const refused = await call(owner, 'DELETE', `/${other.id}`, undefined, build({ store: stuck }))

        expect(refused.status).toBe(409)
        expect(await refused.json()).toMatchObject({
            usages: [],
            hint: 'Projects were published while it was being deleted: try again.'
        })
    })

    describe('testing', () => {
        it.each([
            [
                'a secret that cannot be opened',
                MODULES.get('github'),
                { readConnectionSecret: () => Promise.reject(driverError()) },
                "Grant could not open the connection's secret PRIVATE_KEY. (code ECONNREFUSED) If it keeps happening, check the database and GRANT_MASTER_KEY. A single damaged value is fixed by setting it again on the connection’s page.",
                [{ msg: 'Could not open a connection’s secret', name: 'PRIVATE_KEY', ...DRIVER }],
                {
                    message: [{ id: 'connection_check.secret_unopened.connection_code' }],
                    hint: [{ id: 'failure.secret_unopened.connection' }]
                }
            ],
            [
                'a test that throws',
                { ...MODULES.get('github'), test: () => Promise.reject(driverError()) } as ConnectorModule,
                {},
                'The test could not finish: Grant met an unexpected error. Test again; if it keeps failing, see the server log. (code ECONNREFUSED)',
                [{ msg: 'A connection test could not finish', ...DRIVER }],
                {
                    message: [{ id: 'connection_check.unfinished' }, { id: 'connection_check.met_code' }]
                }
            ]
        ])(
            'keeps a driver’s words from members and the log: %s',
            async (_, module, broken, detail, logged, words) => {
                const owner = person({ [org]: 'owner' })
                const captured = capturedLog()
                const runtime = {
                    store: {
                        readConnectionSecret: store.readConnectionSecret,
                        readProjectSecret: store.readProjectSecret,
                        ...broken
                    },
                    vault,
                    http: createTestContext().http,
                    baseUrl: BASE,
                    clock,
                    log: connectorLogger(captured.log),
                    kv: memoryKv(clock)
                }
                const app = build({ test: (row) => testConnection(runtime, module, row) })
                const view = await created(owner)

                const tested = await (await call(owner, 'POST', `/${view.id}/test`, undefined, app)).text()
                const member = person({ [org]: 'member' })
                const read = await (await call(member, 'GET', `/${view.id}`, undefined, app)).text()

                expect(JSON.parse(tested)).toMatchObject({
                    checks: [{ message: detail, words }],
                    connection: { statusDetail: detail, statusWords: words }
                })
                expect(JSON.parse(read)).toMatchObject({ statusDetail: detail, statusWords: words })
                // Nothing is told beside the English that the English does not hold.
                expect(
                    untold({ message: detail, hint: detail, words: JSON.parse(read).statusWords })
                ).toEqual([])
                expect(tested + read + captured.text()).not.toContain(SECRET)

                expect(captured.entries()).toMatchObject(
                    logged.map((each) => ({ connectionId: view.id, ...each }))
                )
            }
        )

        it('signs in to GitHub with the stored key, records what it found, and keeps the version', async () => {
            const owner = person({ [org]: 'owner' })
            const fake = await fakeGitHub({ now: () => now, repos: {} })
            const runtime = {
                store,
                vault,
                http: createTestContext({ fakes: [fake] }).http,
                baseUrl: BASE,
                clock,
                log: { debug() {}, info() {}, warn() {}, error() {} },
                kv: memoryKv(clock)
            }
            const app = build({ test: (row) => testConnection(runtime, MODULES.get(row.kind), row) })
            const view = await created(owner, {
                config: { clientId: fake.clientId, apiUrl: fake.url },
                secrets: { PRIVATE_KEY: fake.privateKeyPem }
            })
            const response = await call(owner, 'POST', `/${view.id}/test`, undefined, app)
            const text = await response.text()

            expect(response.status).toBe(200)
            expect(JSON.parse(text)).toMatchObject({
                status: 'degraded',
                checkedAt: now.toISOString(),
                checks: [
                    { id: 'sign_in', status: 'ok', message: 'Signs in as the GitHub App Grant (fake).' },
                    { id: 'installed', status: 'warn' },
                    { id: 'webhook_secret', status: 'ok' }
                ],
                connection: {
                    status: 'degraded',
                    statusDetail: expect.stringContaining('The App is not installed anywhere yet'),
                    lastCheckedAt: now.toISOString(),
                    rowVersion: 1
                }
            })
            expect(text).not.toContain('PRIVATE KEY')

            // Credentials GitHub refuses make it an error, with what to do.
            await call(owner, 'PATCH', `/${view.id}`, {
                rowVersion: 1,
                config: { clientId: 'Iv1.other', apiUrl: fake.url }
            })

            const refused = (await (
                await call(owner, 'POST', `/${view.id}/test`, undefined, app)
            ).json()) as {
                status: string
                connection: { statusDetail: string }
            }

            expect(refused.status).toBe('error')
            expect(refused.connection.statusDetail).toContain('GitHub refused the App credentials')
        })

        const found = (status: TestResult['status']): TestResult => ({
            status,
            detail: null,
            checks: [{ id: 'sign_in', status: 'ok', message: 'Signs in.' }],
            checkedAt: now
        })

        it('records nothing about a version changed while it was tested, and says so', async () => {
            const owner = person({ [org]: 'owner' })
            const view = await created(owner)
            const app = build({
                test: async () => {
                    // Saved by someone else while the test ran.
                    await store.updateConnection(
                        { orgId: org },
                        { id: view.id, expectedRowVersion: 1, name: 'renamed', by: ids.next(), now }
                    )
                    return found('error')
                }
            })
            const tested = (await (await call(owner, 'POST', `/${view.id}/test`, undefined, app)).json()) as {
                recorded: boolean
                connection: { status: string; rowVersion: number }
            }

            expect(tested).toMatchObject({
                recorded: false,
                connection: { status: 'pending', rowVersion: 2 }
            })
        })

        it('runs one test of a connection at a time, and a few a minute', async () => {
            const owner = person({ [org]: 'owner' })
            const view = await created(owner)
            let runs = 0
            let release = () => {}
            const app = build({
                test: async () => {
                    runs++
                    await new Promise<void>((resolve) => {
                        release = resolve
                    })
                    return found('ok')
                }
            })
            const first = call(owner, 'POST', `/${view.id}/test`, undefined, app)
            const second = call(owner, 'POST', `/${view.id}/test`, undefined, app)

            await new Promise((resolve) => setTimeout(resolve, 20))
            release()

            expect([(await first).status, (await second).status]).toEqual([200, 200])
            expect(runs).toBe(1)

            for (let round = 1; round < 6; round++) {
                const next = call(owner, 'POST', `/${view.id}/test`, undefined, app)

                await new Promise((resolve) => setTimeout(resolve, 5))
                release()
                expect((await next).status).toBe(200)
            }

            const limited = await call(owner, 'POST', `/${view.id}/test`, undefined, app)

            expect(limited.status).toBe(429)
            expect(limited.headers.get('retry-after')).toBe('60')
            expect(await named(limited)).toMatchObject({
                code: 'connection.test_limited',
                words: { id: 'connection.test_limited', params: { max: 6 } }
            })
        })

        it('does not give a request about a newer version the result of a test of an older one', async () => {
            const owner = person({ [org]: 'owner' })
            const view = await created(owner)
            const tested: number[] = []
            const releases: Array<() => void> = []
            const app = build({
                test: async (row) => {
                    tested.push(row.rowVersion)
                    await new Promise<void>((resolve) => releases.push(resolve))
                    return found('ok')
                }
            })
            const first = call(owner, 'POST', `/${view.id}/test`, undefined, app)

            await new Promise((resolve) => setTimeout(resolve, 20))
            // A new key is saved while the first test runs.
            await call(owner, 'PATCH', `/${view.id}`, { rowVersion: 1, secrets: { PRIVATE_KEY: 'new key' } })

            const second = call(owner, 'POST', `/${view.id}/test`, undefined, app)

            await new Promise((resolve) => setTimeout(resolve, 20))
            for (const release of releases) {
                release()
            }

            expect(((await (await first).json()) as { recorded: boolean }).recorded).toBe(false)
            expect(((await (await second).json()) as { recorded: boolean }).recorded).toBe(true)
            expect(tested).toEqual([1, 2])
        })

        it('does not test a connection that is turned off', async () => {
            const owner = person({ [org]: 'owner' })
            const view = await created(owner)
            const off: Store = {
                ...store,
                getConnection: async (scope, id) => {
                    const row = await store.getConnection(scope, id)

                    return row && { ...row, status: 'disabled' }
                }
            }
            const refused = await call(
                owner,
                'POST',
                `/${view.id}/test`,
                undefined,
                build({ store: off, test: async () => found('ok') })
            )

            expect(refused.status).toBe(409)
            expect(await named(refused)).toMatchObject({
                code: 'connection.disabled',
                hint: 'Turn it on first.',
                words: { id: 'connection.disabled.test' }
            })
        })

        it('says a connection cannot be tested when its connector has no test, and is for owners and admins', async () => {
            const owner = person({ [org]: 'owner' })
            const view = await created(owner)
            const untestable = await call(
                owner,
                'POST',
                `/${view.id}/test`,
                undefined,
                build({ test: async () => undefined })
            )

            expect(untestable.status).toBe(422)
            expect(await named(untestable)).toMatchObject({
                code: 'connection.untestable',
                detail: 'GitHub connections cannot be tested from Grant yet.',
                words: { id: 'connection.untestable', params: { kind: 'GitHub' } }
            })
            expect((await call(person({ [org]: 'member' }), 'POST', `/${view.id}/test`)).status).toBe(403)
            expect((await call(owner, 'POST', `/${ids.next()}/test`)).status).toBe(404)
            // Untested, it stays as it was.
            expect((await store.getConnection({ orgId: org }, view.id))?.status).toBe('pending')
        })

        it('says a test stopped before it finished found nothing, and records nothing, but hides no other error', async () => {
            const owner = person({ [org]: 'owner' })
            const view = await created(owner)
            const stopped = await call(
                owner,
                'POST',
                `/${view.id}/test`,
                undefined,
                build({
                    test: async () => {
                        throw new DOMException('The job ran out of time.', 'TimeoutError')
                    }
                })
            )

            expect(stopped.status).toBe(503)
            expect(await named(stopped)).toMatchObject({
                code: 'connection.test_interrupted',
                hint: 'Test it again.',
                words: { id: 'connection.test_interrupted' }
            })
            expect((await store.getConnection({ orgId: org }, view.id))?.status).toBe('pending')

            const broken = await call(
                owner,
                'POST',
                `/${view.id}/test`,
                undefined,
                build({
                    test: async () => {
                        throw new Error('connection terminated unexpectedly')
                    }
                })
            )

            // A server error, as before: logged, and not passed off as a test to run again.
            expect(broken.status).toBe(500)
            expect(await broken.text()).not.toContain('connection.test_interrupted')
        })
    })

    describe('in projects', () => {
        const projects = (headers: Record<string, string>, method: string, path: string, body?: unknown) =>
            app.request(`${BASE}/api/v1/projects${path}`, {
                method,
                headers: { ...headers, 'content-type': 'application/json' },
                ...(body !== undefined && { body: JSON.stringify(body) })
            })

        const check = async (headers: Record<string, string>, connection: string) =>
            (await (
                await projects(headers, 'POST', '/web/config/validate', { document: documentOf(connection) })
            ).json()) as { valid: boolean; errors: Array<{ code: string }> }

        it("checks a document against the organization's own connections", async () => {
            const owner = person({ [org]: 'owner' })

            expect((await projects(owner, 'POST', '', { slug: 'web', name: 'Web' })).status).toBe(201)

            const repo = await created(owner)
            const chat = await created(owner, { kind: 'google_chat', name: 'Chat', config: {}, secrets: {} })
            const theirs = await created(person({ [otherOrg]: 'owner' }, otherOrg))

            expect(await check(owner, repo.id)).toMatchObject({ valid: true })
            expect((await check(owner, chat.id)).errors.map((issue) => issue.code)).toEqual(['CFG-201'])
            expect((await check(owner, theirs.id)).errors.map((issue) => issue.code)).toEqual(['CFG-200'])
            expect((await check(owner, ids.next())).errors.map((issue) => issue.code)).toEqual(['CFG-200'])
        })

        it('keeps a connection that a published configuration uses, and says where', async () => {
            const owner = person({ [org]: 'owner' })

            expect((await projects(owner, 'POST', '', { slug: 'web', name: 'Web' })).status).toBe(201)

            const repo = await created(owner)

            expect(
                (
                    await projects(owner, 'PUT', '/web/config/draft', {
                        document: documentOf(repo.id),
                        baseRevisionId: null
                    })
                ).status
            ).toBe(201)

            const etag = (await projects(owner, 'GET', '/web/config/draft')).headers.get('etag') as string
            const published = await app.request(`${BASE}/api/v1/projects/web/config/publish`, {
                method: 'POST',
                headers: { ...owner, 'content-type': 'application/json', 'if-match': etag },
                body: JSON.stringify({ acknowledgeWarnings: true })
            })

            expect(published.status).toBe(200)

            // Written in capitals, it is the same connection, and the answer still says where it is used.
            const refused = await call(owner, 'DELETE', `/${repo.id.toUpperCase()}`)

            expect(refused.status).toBe(409)
            expect(await named(refused)).toMatchObject({
                code: 'connection.in_use',
                words: { id: 'connection.in_use.publish' },
                usages: [{ projectId: expect.any(String), path: expect.stringContaining('sources') }]
            })
            expect(await opened(repo.id, 'PRIVATE_KEY')).toBe(PRIVATE_KEY)
        })

        it('publishes nothing when the connection is deleted between the check and the write', async () => {
            const owner = person({ [org]: 'owner' })

            expect((await projects(owner, 'POST', '', { slug: 'web', name: 'Web' })).status).toBe(201)

            const repo = await created(owner)

            await projects(owner, 'PUT', '/web/config/draft', {
                document: documentOf(repo.id),
                baseRevisionId: null
            })

            const racing: Store = {
                ...store,
                publish: async (input) => {
                    expect(await store.deleteConnection({ orgId: org }, repo.id)).toMatchObject({
                        status: 'deleted'
                    })
                    return store.publish(input)
                }
            }
            const etag = (await projects(owner, 'GET', '/web/config/draft')).headers.get('etag') as string
            const published = await build({ projects: racing }).request(
                `${BASE}/api/v1/projects/web/config/publish`,
                {
                    method: 'POST',
                    headers: { ...owner, 'content-type': 'application/json', 'if-match': etag },
                    body: JSON.stringify({ acknowledgeWarnings: true })
                }
            )

            expect(published.status).toBe(409)
            expect(await published.json()).toMatchObject({
                code: 'config.connection_missing',
                hint: 'Choose another connection in the draft, then publish again.'
            })
            expect(await store.connectionUsages({ orgId: org }, repo.id)).toEqual([])
        })

        it('checks the connections again when a change to a protected environment is approved', async () => {
            const author = person({ [org]: 'owner' })
            const approver = person({ [org]: 'owner' })

            expect((await projects(author, 'POST', '', { slug: 'web', name: 'Web' })).status).toBe(201)

            const repo = await created(author)
            const document = {
                ...documentOf(repo.id),
                environments: [
                    {
                        id: 'production',
                        name: 'Production',
                        protected: true,
                        policies: { approvals: { required: 1 } }
                    }
                ]
            }
            await projects(author, 'PUT', '/web/config/draft', { document, baseRevisionId: null })

            const etagOf = async (who: Record<string, string>) =>
                (await projects(who, 'GET', '/web/config/draft')).headers.get('etag') as string
            const post = async (who: Record<string, string>, path: string) =>
                app.request(`${BASE}/api/v1/projects/web/config${path}`, {
                    method: 'POST',
                    headers: { ...who, 'content-type': 'application/json', 'if-match': await etagOf(who) },
                    body: JSON.stringify({ acknowledgeWarnings: true })
                })

            const submitted = await post(author, '/publish')

            expect(submitted.status, await submitted.clone().text()).toBe(202)

            const { revisionId } = (await submitted.json()) as { revisionId: string }
            const approved = await post(approver, `/revisions/${revisionId}/approve`)

            expect(approved.status).toBe(200)
            expect(await approved.json()).toMatchObject({ status: 'published' })
        })

        it("binds an import's connection placeholders to the organization's connections", async () => {
            const owner = person({ [org]: 'owner' })
            const repo = await created(owner)
            const chat = await created(owner, { kind: 'google_chat', name: 'Chat', config: {}, secrets: {} })
            const imported = (connection: string) =>
                projects(owner, 'POST', '/import', {
                    envelope: {
                        kind: 'grant.project',
                        exportVersion: 1,
                        grantVersion: '0.0.0',
                        placeholders: {
                            REPO_CONNECTION: {
                                type: 'connection',
                                capability: 'source',
                                connectorKind: 'github'
                            }
                        },
                        document: documentOf('${REPO_CONNECTION}')
                    },
                    project: { slug: 'web', name: 'Web' },
                    bindings: { REPO_CONNECTION: connection },
                    reviewedRisks: true
                })

            const wrong = await imported(chat.id)

            expect(wrong.status).toBe(422)
            expect(await wrong.json()).toMatchObject({
                code: 'import.invalid',
                errors: [{ code: 'CFG-608', message: expect.stringContaining('needs a github connection') }]
            })

            // A placeholder that declares nothing is checked where it is used: here, a source's repository.
            const undeclared = await projects(owner, 'POST', '/import', {
                envelope: {
                    kind: 'grant.project',
                    exportVersion: 1,
                    grantVersion: '0.0.0',
                    placeholders: { ANY: { type: 'connection' } },
                    document: documentOf('${ANY}')
                },
                project: { slug: 'other', name: 'Other' },
                bindings: { ANY: chat.id },
                reviewedRisks: true
            })

            expect(undeclared.status).toBe(422)
            expect(await undeclared.json()).toMatchObject({
                code: 'import.invalid',
                errors: [{ code: 'CFG-201', path: 'document.sources[repo].connection' }]
            })

            const response = await imported(repo.id)

            expect(response.status).toBe(201)
            expect(await response.json()).toMatchObject({ unboundConnections: [] })

            const draft = (await (await projects(owner, 'GET', '/web/config/draft')).json()) as {
                document: { sources: Array<{ connection: string }> }
            }

            expect(draft.document.sources[0]?.connection).toBe(repo.id)
        })

        it("checks an import against the organization's own connections", async () => {
            const owner = person({ [org]: 'owner' })
            const repo = await created(owner)
            const envelope = (connection: string) => ({
                kind: 'grant.project',
                exportVersion: 1,
                grantVersion: '0.0.0',
                metadata: { id: 'web', name: 'Web', version: '1.0.0', description: 'The web app.' },
                document: documentOf(connection)
            })
            const importCheck = async (connection: string) =>
                (await (
                    await projects(owner, 'POST', '/import/check', { envelope: envelope(connection) })
                ).json()) as { valid: boolean; errors: Array<{ code: string }> }

            expect((await importCheck(ids.next())).errors.map((issue) => issue.code)).toContain('CFG-200')
            expect((await importCheck(repo.id)).errors.map((issue) => issue.code)).not.toContain('CFG-200')
        })
    })
})
