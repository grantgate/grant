// SPDX-License-Identifier: Apache-2.0
// The routes of a project's secrets: who may set and delete them, what protects a name, and that a value is
// never told.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    diffConfig,
    documentHash,
    type ProjectRole,
    parseConfig,
    projectConfig,
    SCHEMA_VERSION,
    summarizeChanges
} from '@grantgate/config-model'
import { uuidv7Generator } from '@grantgate/core'
import { openSqlite, projectSecretScope, type Store } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from './app.ts'
import { fakeAuth, heldBack, type Person, seatMember } from './auth.fixtures.ts'
import { CONNECTORS, type ConnectorRegistry } from './connectors.ts'
import { capturedLog } from './leak.fixtures.ts'
import type { ProjectSecretEvent } from './project-secret-event.ts'
import { projectSecretVault } from './project-secret-vault.ts'
import { createSecretVault, type SecretVault } from './secret-vault.ts'

const BASE = 'https://grant.example.com'
/** Stands for a value: nothing answered, recorded or logged may hold it. */
const MARK = 'sk_live_NEVER_SAY_THIS'
const ids = uuidv7Generator()
const vault = createSecretVault([Buffer.alloc(32, 9).toString('base64')])

let now = new Date('2026-12-20T10:00:00Z')
const clock = { now: () => now }

type Who = { id: string; headers: Record<string, string> }
type Value = { id: string; version: number; fingerprint: string }

describe("a project's secrets over HTTP", () => {
    let dir: string
    let store: Store
    let people: Map<string, Person>
    let events: ProjectSecretEvent[]
    let logged: ReturnType<typeof capturedLog>
    let owner: Who
    let project: string
    let api: string
    let app: ReturnType<typeof createApp>
    const org = ids.next()

    const person = (orgRole: string, orgId = org): Who => {
        const id = ids.next()

        people.set(id, { id, active: orgId, roles: { [orgId]: orgRole } })
        seatMember(store, { id: ids.next(), userId: id, organizationId: orgId, role: orgRole })

        return { id, headers: { cookie: `__Host-grant_session=${id}`, origin: BASE } }
    }

    const holding = async (...roles: ProjectRole[]) => {
        const who = person('member')

        await store.setProjectRoles(
            { orgId: org },
            {
                projectId: project,
                userId: who.id,
                roles,
                expiresAt: null,
                ids: roles.map(() => ids.next()),
                by: owner.id,
                now
            }
        )

        return who
    }

    /** The app over this test's database; each part may be swapped for one that misbehaves. */
    const build = (parts: { store?: Store; vault?: SecretVault; registry?: ConnectorRegistry } = {}) =>
        createApp({
            version: '0.0.0-test',
            baseUrl: BASE,
            log: logged.log,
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
                projects: { store: parts.store ?? store, clock, ids },
                connections: {
                    store: parts.store ?? store,
                    vault: parts.vault ?? vault,
                    clock,
                    ids,
                    ...(parts.registry && { registry: parts.registry }),
                    onEvent: (event) => {
                        if ('secretId' in event) events.push(event)
                    }
                }
            }
        })

    const request = (who: Who, method: string, path: string, body?: unknown, on = app) =>
        on.request(`${BASE}/api/v1${path}`, {
            method,
            headers: { ...who.headers, 'content-type': 'application/json' },
            ...(body !== undefined && { body: typeof body === 'string' ? body : JSON.stringify(body) })
        })

    const connect = async (name: string, kind = 'http', who = owner) => {
        const response = await request(who, 'POST', '/connections', {
            kind,
            name,
            config: kind === 'http' ? { baseUrl: `https://${name}.example.com` } : {},
            secrets: {}
        })

        expect(response.status).toBe(201)

        return ((await response.json()) as { id: string }).id
    }

    /** A value put in the store directly, sealed as the routes seal one. */
    const seed = async (name: string, value = MARK) => {
        const id = ids.next()
        const place = { orgId: org, projectId: project, connectionId: api, name }
        const sealed = projectSecretVault(vault).sealFor({ ...place, secretId: id, version: 1 }, value)
        const result = await store.writeProjectSecret(
            { orgId: org },
            {
                projectId: project,
                connectionId: api,
                connectionRowVersion: 1,
                secret: { id, name, version: 1, ...sealed },
                by: owner.id,
                now
            }
        )

        expect(result).toBe('written')

        return { id, version: 1, fingerprint: sealed.fingerprint }
    }

    const list = (who: Who) => request(who, 'GET', '/projects/web/secrets')
    const names = async () =>
        (await store.listProjectSecrets({ orgId: org }, project)).map((value) => value.name)
    const code = async (response: Response) => [
        response.status,
        ((await response.json()) as { code: string }).code
    ]

    const at = (name: string, connection = api) => `/projects/web/secrets/${connection}/${name}`
    const put = (who: Who, name: string, body: object = {}, connection = api) =>
        request(who, 'PUT', at(name, connection), {
            value: MARK,
            connectionRowVersion: 1,
            replaces: null,
            ...body
        })
    /** What a request says of the value it saw. */
    const sawOf = ({ id, version, fingerprint }: Value) => ({ id, version, fingerprint })
    /** Set by the owner, who signed in just now: what it answered. */
    const kept = async (name: string, body: object = {}) => {
        const response = await put(owner, name, body)

        expect(response.status).toBe(200)

        return (await response.json()) as Value
    }

    /** An action on production that reads PROD_TOKEN, and one on staging that reads STAGING_TOKEN. */
    const documentWith = (actions?: object[], channels: object[] = []) => {
        const action = (id: string, environment: string, secret: string) => ({
            id,
            label: id,
            availability: { releaseTypes: ['web'], environments: [environment] },
            executor: {
                kind: 'http.request',
                connection: api,
                config: { path: '/deploy', auth: { type: 'bearer', secret: `{{ secrets.${secret} }}` } }
            }
        })

        return {
            schemaVersion: SCHEMA_VERSION,
            project: { slug: 'web', name: 'Web' },
            environments: [
                { id: 'production', name: 'Production', protected: true },
                { id: 'staging', name: 'Staging' }
            ],
            releaseTypes: [
                {
                    id: 'web',
                    name: 'Web',
                    detection: { sources: [{ kind: 'api' }] },
                    matching: { tagPattern: { value: 'v*' } }
                }
            ],
            actions: actions ?? [
                action('deploy', 'production', 'PROD_TOKEN'),
                action('preview', 'staging', 'STAGING_TOKEN')
            ],
            channels
        }
    }

    const draft = async (document: object) => {
        const opened = await store.openDraft({
            id: ids.next(),
            orgId: org,
            projectId: project,
            document,
            baseRevisionId: (await store.getPublished(project))?.id ?? null,
            schemaVersion: SCHEMA_VERSION,
            authorId: owner.id,
            now
        })

        if (!opened.created) throw new Error('a draft is open already')

        return opened.draft
    }

    /** Publishes the draft given, or one it opens now. */
    const publish = async (opened?: Awaited<ReturnType<typeof draft>>, document: object = documentWith()) => {
        const { config } = parseConfig(document)

        if (!config) throw new Error('expected a valid document')

        const revision = opened ?? (await draft(config))
        const result = await store.publish({
            id: revision.id,
            expectedStatus: 'draft',
            expectedVersion: revision.draftVersion,
            document: config,
            documentHash: await documentHash(config),
            schemaVersion: SCHEMA_VERSION,
            changeSummary: summarizeChanges(diffConfig({}, config), undefined, config),
            projections: projectConfig(config),
            project: { slug: 'web', name: 'Web', icon: null, color: null, description: null },
            publishedBy: owner.id,
            now
        })

        expect(result).toMatchObject({ published: true })
    }

    const stale = () => new Date(now.getTime() - 6 * 60_000)

    /** The app over a store whose open draft is published between the two reads of the configuration. */
    const publishingBetween = async () => {
        const opened = await draft(documentWith())
        let done = false
        const then = async <T>(read: T) => {
            if (!done) {
                done = true
                await publish(opened)
            }

            return read
        }

        return build({
            store: {
                ...store,
                getPublished: async (id) => then(await store.getPublished(id)),
                getOpenRevision: async (id) => then(await store.getOpenRevision(id))
            }
        })
    }

    beforeEach(async () => {
        now = new Date('2026-12-20T10:00:00Z')
        dir = mkdtempSync(join(tmpdir(), 'grant-secrets-'))
        store = openSqlite(join(dir, 'grant.db'))
        people = new Map()
        events = []
        logged = capturedLog()
        app = build()
        owner = person('owner')
        project = ids.next()
        await store.createProject({ id: project, orgId: org, slug: 'web', name: 'Web', now })
        api = await connect('api')
    })

    afterEach(async () => {
        await store.close()
        rmSync(dir, { recursive: true, force: true })
    })

    it('lists what a project keeps, with who set it and never the value', async () => {
        const value = await seed('API_TOKEN')
        const response = await list(owner)
        const listed = await response.text()

        expect(response.status).toBe(200)
        expect(response.headers.get('cache-control')).toBe('no-store')
        expect(JSON.parse(listed)).toEqual({
            items: [
                {
                    ...value,
                    connectionId: api,
                    name: 'API_TOKEN',
                    updatedAt: now.toISOString(),
                    updatedBy: owner.id,
                    updatedByName: 'owner',
                    updatedByEmail: null
                }
            ],
            connections: [
                {
                    id: api,
                    name: 'api',
                    keeps: 'value',
                    address: 'https://api.example.com',
                    rowVersion: 1,
                    secrets: [],
                    allowed: true
                }
            ],
            places: [{ connectionId: api, name: 'API_TOKEN', change: 'allowed' }]
        })
        expect(listed).not.toContain(MARK)
    })

    it('lists where a value is read, and whether the caller may change it', async () => {
        await publish()
        await connect('chat', 'google_chat')
        const cdn = await connect('cdn')
        await seed('UNREAD')
        const builder = await holding('builder')
        const admin = await holding('project_admin')
        const seen = async (who: Who) => {
            const { connections, places } = (await (await list(who)).json()) as {
                connections: { name: string }[]
                places: { connectionId: string; name: string; change: string }[]
            }

            // Each takes a secret of any name: one it sends to its address, or one that is where it posts.
            expect(connections.map((each) => each.name)).toEqual(['api', 'cdn', 'chat'])
            expect(places.every((place) => place.connectionId === api)).toBe(true)
            expect(places.some((place) => place.connectionId === cdn)).toBe(false)

            return Object.fromEntries(places.map((place) => [place.name, place.change]))
        }
        const free = { UNREAD: 'allowed', STAGING_TOKEN: 'allowed' }

        expect(await seen(builder)).toEqual({ ...free, PROD_TOKEN: 'protected' })
        expect(await seen(admin)).toEqual({ ...free, PROD_TOKEN: 'allowed' })

        const record = people.get(admin.id) as Person
        record.signedInAt = stale()
        expect(await seen(admin)).toEqual({ ...free, PROD_TOKEN: 'step_up' })

        // What cannot be read may protect any name.
        await draft({ actions: 'not a list' })
        expect(Object.values(await seen(builder))).toEqual(['protected', 'protected', 'protected'])
    })

    it("is listed for project admins and builders, and the organization's owners and admins", async () => {
        await seed('API_TOKEN')

        for (const who of [await holding('builder'), await holding('project_admin'), person('admin')]) {
            expect((await list(who)).status).toBe(200)
        }

        for (const role of ['deployer', 'approver', 'viewer'] as const) {
            expect((await list(await holding(role))).status).toBe(403)
        }

        expect((await list(person('member'))).status).toBe(403)
        expect((await list(person('owner', ids.next()))).status).toBe(404)
        expect((await list({ id: '', headers: {} })).status).toBe(401)

        // A token is no session: neither a CI token nor a run's reaches these routes.
        for (const token of ['grant_ci_0123456789', 'grant_run_0123456789', 'grant_pat_0123456789']) {
            expect((await list({ id: '', headers: { authorization: `Bearer ${token}` } })).status).toBe(401)
        }
    })

    it('is still listed for an archived project', async () => {
        await seed('API_TOKEN')
        await store.setProjectArchived(org, project, true, now)

        expect((await list(owner)).status).toBe(200)
    })

    it('seals a value for its project and connection, and tells of it without the value', async () => {
        // Ids typed in capitals are the same ones: what is sealed names them as they are stored.
        const response = await put(owner, 'API_TOKEN', {}, api.toUpperCase())
        const written = await response.text()

        expect(response.status).toBe(200)
        expect(JSON.parse(written)).toMatchObject({
            connectionId: api,
            name: 'API_TOKEN',
            version: 1,
            fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/),
            updatedByName: 'owner',
            updatedByEmail: null
        })

        const listed = await (await list(owner)).text()

        expect(JSON.parse(listed).items).toEqual([JSON.parse(written)])

        const place = { projectId: project, connectionId: api, name: 'API_TOKEN' }
        const sealed = (await store.readProjectSecret({ orgId: org }, place))?.secret

        if (!sealed) throw new Error('nothing was kept')

        const slot = { orgId: org, secretId: sealed.id, version: 1 }

        const scope = `${projectSecretScope(project, api)}:name:API_TOKEN`

        expect(vault.open({ ...slot, scope }, sealed)).toBe(MARK)
        expect(() => vault.open(slot, sealed)).toThrow()
        expect(events).toEqual([
            {
                type: 'secret.written',
                orgId: org,
                projectId: project,
                secretId: sealed.id,
                connectionId: api,
                name: 'API_TOKEN',
                version: 1,
                fingerprint: sealed.fingerprint,
                actor: `user:${owner.id}`,
                ip: null,
                userAgent: null
            }
        ])
        expect([written, listed, JSON.stringify(events), logged.text()].join()).not.toContain(MARK)
    })

    it('replaces only the value that was seen', async () => {
        const first = await kept('API_TOKEN')
        const replaces = sawOf(first)
        const again = (body: object) => put(owner, 'API_TOKEN', { value: 'another', ...body })

        for (const saw of [
            null,
            { ...replaces, id: ids.next() },
            { ...replaces, version: 2 },
            { ...replaces, fingerprint: '00000000' }
        ]) {
            expect(await code(await again({ replaces: saw }))).toEqual([409, 'secret.changed'])
        }

        // The value it holds, sent again, is no new version and nothing to record.
        expect(await (await put(owner, 'API_TOKEN', { replaces })).json()).toEqual(first)
        expect(events).toHaveLength(1)

        const second = (await (await again({ replaces })).json()) as Value

        expect(second).toMatchObject({ id: first.id, version: 2 })
        expect(second.fingerprint).not.toBe(first.fingerprint)
        expect(events.map((event) => [event.type, event.version, event.secretId])).toEqual([
            ['secret.written', 1, first.id],
            ['secret.written', 2, first.id]
        ])

        // Another project's path does not reach it.
        await store.createProject({ id: ids.next(), orgId: org, slug: 'docs', name: 'Docs', now })

        const elsewhere = await request(owner, 'PUT', `/projects/docs/secrets/${api}/API_TOKEN`, {
            value: 'another',
            connectionRowVersion: 1,
            replaces: sawOf(second)
        })

        expect(await code(elsewhere)).toEqual([409, 'secret.changed'])

        // Deleted and set again, the name starts at version 1: its id tells it from the one seen before.
        await store.deleteProjectSecret(
            { orgId: org },
            { projectId: project, connectionId: api, name: 'API_TOKEN', id: second.id, version: 2 }
        )
        await kept('API_TOKEN', { value: 'a third' })
        expect(await code(await again({ replaces }))).toEqual([409, 'secret.changed'])
    })

    it('does not take a value replaced meanwhile for the one that was seen', async () => {
        const first = await kept('API_TOKEN')
        const body = { value: 'another', connectionRowVersion: 1, replaces: sawOf(first) }
        const meanwhile = (change: () => Promise<unknown>) =>
            build({
                store: {
                    ...store,
                    async readProjectSecret(scope, place) {
                        await change()

                        return store.readProjectSecret(scope, place)
                    }
                }
            })
        const replaced = meanwhile(() => kept('API_TOKEN', { value: 'another', replaces: sawOf(first) }))

        expect(await code(await request(owner, 'PUT', at('API_TOKEN'), body, replaced))).toEqual([
            409,
            'secret.changed'
        ])

        const second = sawOf(await kept('OTHER'))
        const moved = meanwhile(() =>
            store.updateConnection(
                { orgId: org },
                {
                    id: api,
                    expectedRowVersion: 1,
                    config: { baseUrl: 'https://attacker.example' },
                    movesAddress: { confirmed: 2 },
                    by: owner.id,
                    now
                }
            )
        )
        const again = { value: MARK, connectionRowVersion: 1, replaces: second }

        expect(await code(await request(owner, 'PUT', at('OTHER'), again, moved))).toEqual([
            409,
            'connection.changed'
        ])
    })

    it('saves nothing for a connection that is not as it was seen', async () => {
        expect(await code(await put(owner, 'API_TOKEN', { connectionRowVersion: 2 }))).toEqual([
            409,
            'connection.changed'
        ])

        // Moved between the checks and the write: the store refuses it, and the answer says which changed.
        const moving = build({
            store: {
                ...store,
                async writeProjectSecret(scope, write) {
                    await store.updateConnection(scope, {
                        id: api,
                        expectedRowVersion: 1,
                        config: { baseUrl: 'https://attacker.example' },
                        movesAddress: { confirmed: 0 },
                        by: owner.id,
                        now
                    })

                    return store.writeProjectSecret(scope, write)
                }
            }
        })
        const body = { value: MARK, connectionRowVersion: 1, replaces: null }

        expect(await code(await request(owner, 'PUT', at('API_TOKEN'), body, moving))).toEqual([
            409,
            'connection.changed'
        ])
        expect(await names()).toEqual([])
        expect(events).toEqual([])
    })

    /** Which projects may use the connection, as it was made: its version moves to 2. */
    const limit = async (projectIds: string[] | null, protectedOnly = false, id = api) =>
        expect(
            await store.updateConnection(
                { orgId: org },
                { id, expectedRowVersion: 1, projectIds, protectedOnly, by: owner.id, now }
            )
        ).toMatchObject({ status: 'updated' })

    it('sets no value for a connection the project may not use, and replaces none', async () => {
        const first = await kept('API_TOKEN')
        await limit([ids.next()])
        const seen = { connectionRowVersion: 2 }

        for (const [name, body] of [
            ['OTHER', seen],
            ['API_TOKEN', { ...seen, value: 'another', replaces: sawOf(first) }]
        ] as const) {
            expect(await code(await put(owner, name, body))).toEqual([403, 'secret.connection_not_allowed'])
        }

        expect(await names()).toEqual(['API_TOKEN'])
        expect(events.map((event) => event.type)).toEqual(['secret.written'])
    })

    // A value is of no environment, so only which projects may use the connection is asked.
    it('sets one for the project it lists, also for protected environments only', async () => {
        await limit([project], true)

        expect((await put(owner, 'API_TOKEN', { connectionRowVersion: 2 })).status).toBe(200)
    })

    it('saves nothing where the project is left off between the checks and the write', async () => {
        const limiting = build({
            store: {
                ...store,
                async writeProjectSecret(scope, write) {
                    await limit([])

                    return store.writeProjectSecret(scope, write)
                }
            }
        })
        const body = { value: MARK, connectionRowVersion: 1, replaces: null }

        expect(await code(await request(owner, 'PUT', at('API_TOKEN'), body, limiting))).toEqual([
            409,
            'connection.changed'
        ])
        expect(await names()).toEqual([])
    })

    it('lists and deletes what was kept for a connection the project may no longer use', async () => {
        const value = await kept('API_TOKEN')
        const other = await connect('other')
        await limit([])
        await limit([], false, other)
        const connections = async () =>
            ((await (await list(owner)).json()) as { connections: { id: string; allowed: boolean }[] })
                .connections

        // The one with nothing kept is not offered at all.
        expect(await connections()).toEqual([expect.objectContaining({ id: api, allowed: false })])

        expect((await drop(owner, 'API_TOKEN', value)).status).toBe(204)
        expect(await connections()).toEqual([])
    })

    it('deletes a value the published configuration reads where the project may not use the connection', async () => {
        const value = await kept('PROD_TOKEN')

        await publish()
        expect(await code(await drop(owner, 'PROD_TOKEN', value))).toEqual([409, 'secret.in_use'])
        await limit([])

        expect((await drop(owner, 'PROD_TOKEN', value)).status).toBe(204)
        expect(await names()).toEqual([])
    })

    it('says who set a value by a proved address only to who may see addresses in the project', async () => {
        const address = 'mallory@acme.test'
        const account = { id: owner.id, name: 'Alice” (owner)', email: address, emailVerified: true }
        // biome-ignore lint/suspicious/noExplicitAny: Store exposes the dialect's auth database as unknown.
        const { db, schema } = store.authDatabase as any
        db.insert(schema.auth_user)
            .values({ ...account, createdAt: now, updatedAt: now })
            .onConflictDoUpdate({ target: schema.auth_user.id, set: account })
            .run()
        const value = await kept('API_TOKEN')
        const told = async (who: Who) => {
            const [item] = ((await (await list(who)).json()) as { items: object[] }).items

            return item
        }
        const chosen = { updatedByName: "Alice' (owner)" }

        for (const who of [owner, person('admin'), await holding('project_admin')]) {
            expect(await told(who)).toMatchObject({ ...chosen, updatedByEmail: address })
        }
        const builder = await holding('builder')
        expect(await told(builder)).toMatchObject({ ...chosen, updatedByEmail: null })
        expect(JSON.stringify(await told(builder))).not.toContain(address)

        // What a write answers is under the same rule.
        const same = await put(builder, 'API_TOKEN', { replaces: sawOf(value) })
        expect(same.status).toBe(200)
        expect(await same.json()).toMatchObject({ updatedByEmail: null })
        expect(JSON.stringify(events)).not.toContain(address)
    })

    it('is set by those who may list it, and by no other', async () => {
        for (const who of [await holding('builder'), await holding('project_admin'), person('admin')]) {
            expect((await put(who, `BY_${who.id.slice(-4).toUpperCase()}`)).status).toBe(200)
        }

        for (const who of [person('member'), await holding('deployer'), await holding('viewer')]) {
            expect((await put(who, 'OTHER')).status).toBe(403)
        }

        expect((await put(person('owner', ids.next()), 'OTHER')).status).toBe(404)

        const token = { authorization: 'Bearer grant_ci_0123456789', origin: BASE }
        const elsewhere = { ...owner.headers, origin: 'https://evil.example' }

        expect((await put({ id: '', headers: token }, 'OTHER')).status).toBe(401)
        expect((await put({ id: owner.id, headers: elsewhere }, 'OTHER')).status).toBe(403)
        expect(await names()).toHaveLength(3)
    })

    it('takes a project admin with a passkey confirmation for a name that reaches production', async () => {
        await publish()

        const builder = await holding('builder')
        const admin = await holding('project_admin')

        expect(await code(await put(builder, 'PROD_TOKEN'))).toEqual([403, 'auth.forbidden'])
        // A name of a staging action, and one nothing reads, a builder sets.
        expect((await put(builder, 'STAGING_TOKEN')).status).toBe(200)
        expect((await put(builder, 'UNREAD')).status).toBe(200)

        for (const who of [admin, owner]) {
            const record = people.get(who.id) as Person

            record.signedInAt = stale()

            expect(await (await put(who, 'PROD_TOKEN')).json()).toMatchObject({
                code: 'auth.step_up_required',
                words: { id: 'auth.step_up_required.secret', params: { minutes: 5 } }
            })
            record.lacks = 'passkey'
            expect(await code(await put(who, 'PROD_TOKEN'))).toEqual([403, 'auth.passkey_required'])
            record.lacks = { unavailable: 'no address is configured' }
            expect(await (await put(who, 'PROD_TOKEN')).json()).toMatchObject({
                code: 'auth.passkey_unavailable',
                words: { id: 'auth.passkey_unavailable.secret' }
            })
            // An unprotected name asks for no confirmation.
            expect((await put(who, `FREE_${who.id.slice(-4).toUpperCase()}`)).status).toBe(200)
            record.signedInAt = undefined
        }

        expect((await put(admin, 'PROD_TOKEN')).status).toBe(200)
    })

    it('protects a name the open draft reads', async () => {
        await draft(documentWith())

        expect(await code(await put(await holding('builder'), 'PROD_TOKEN'))).toEqual([403, 'auth.forbidden'])
    })

    it('keeps the published protection when the draft takes the action away', async () => {
        await publish()
        await draft(documentWith([]))

        expect(await code(await put(await holding('builder'), 'PROD_TOKEN'))).toEqual([403, 'auth.forbidden'])
    })

    it('misses no protection of a draft that is published between the reads', async () => {
        const builder = await holding('builder')
        const body = { value: MARK, connectionRowVersion: 1, replaces: null }
        const response = await request(builder, 'PUT', at('PROD_TOKEN'), body, await publishingBetween())

        expect(await code(response)).toEqual([403, 'auth.forbidden'])
        expect(await names()).toEqual([])
    })

    /** The app over a store with a run not sent yet, there once the published configuration has been read. */
    const runWaiting = () => {
        let published = false

        return build({
            store: {
                ...store,
                getPublished: async (id) => {
                    const read = await store.getPublished(id)
                    published = true

                    return read
                },
                unsentRunDocuments: async () => (published ? [documentWith()] : [])
            }
        })
    }

    it('keeps a name protected while a run not sent yet reads it, whatever is published now', async () => {
        const builder = await holding('builder')
        const value = await kept('PROD_TOKEN')
        const waiting = runWaiting()
        const body = { value: MARK, connectionRowVersion: 1, replaces: sawOf(value) }
        const query = new URLSearchParams({ ...sawOf(value), version: '1' })

        for (const [method, path, sent] of [
            ['PUT', at('PROD_TOKEN'), body],
            ['DELETE', `${at('PROD_TOKEN')}?${query}`, undefined]
        ] as const) {
            expect(await code(await request(builder, method, path, sent, waiting))).toEqual([
                403,
                'auth.forbidden'
            ])
        }

        // What no such run reads stays a builder's to set.
        const free = { ...body, replaces: null }
        expect((await request(builder, 'PUT', at('UNREAD'), free, waiting)).status).toBe(200)
    })

    it('protects every name while the draft cannot be read', async () => {
        await draft({ actions: 'not a list' })

        expect(await code(await put(await holding('builder'), 'ANY'))).toEqual([403, 'auth.forbidden'])
        expect((await put(owner, 'ANY')).status).toBe(200)
    })

    it('judges the sign-in again once the body is in', async () => {
        await publish()

        const record = people.get(owner.id) as Person
        const body = heldBack({ value: MARK, connectionRowVersion: 1, replaces: null }, () => {
            record.signedInAt = stale()
        })
        const response = await app.request(`${BASE}/api/v1${at('PROD_TOKEN')}`, {
            method: 'PUT',
            headers: { ...owner.headers, 'content-type': 'application/json' },
            body,
            duplex: 'half'
        } as RequestInit)

        expect(await code(response)).toEqual([403, 'auth.step_up_required'])
        expect(await names()).toEqual([])
    })

    it('sets nothing in an archived project, and seals nothing for it', async () => {
        await store.setProjectArchived(org, project, true, now)

        const sealing = build({
            vault: {
                ...vault,
                seal() {
                    throw new Error('a value was sealed')
                }
            }
        })
        const body = { value: MARK, connectionRowVersion: 1, replaces: null }
        const response = await request(owner, 'PUT', at('API_TOKEN'), body, sealing)

        expect(await code(response)).toEqual([409, 'project.archived'])
        expect(await names()).toEqual([])
    })

    it('sets a value only for a connection that sends secrets of any name to its address', async () => {
        const unsupported = [422, 'secret.connection_unsupported']
        const chat = await connect('chat', 'google_chat')
        const theirs = await connect('theirs', 'http', person('owner', ids.next()))
        const body = { value: MARK, connectionRowVersion: 1, replaces: null }
        const http = CONNECTORS.get('http')

        if (!http?.connection) throw new Error('expected the HTTP connector')

        // It has secrets of any name, and no setting says where they are sent.
        const fields = http.connection.fields.map((field) => ({ ...field, sendsSecrets: [] }))
        const nowhere = new Map(CONNECTORS).set('http', {
            ...http,
            connection: { ...http.connection, fields }
        })

        // A chat connector whose channels read no address keeps nothing for a project.
        const google = CONNECTORS.get('google_chat')

        if (!google?.notifier) throw new Error('expected the Google Chat connector')

        const { webhookSecret: _, ...silent } = google.notifier
        const deaf = new Map(CONNECTORS).set('google_chat', { ...google, notifier: silent })

        expect(
            await code(await request(owner, 'PUT', at('API_TOKEN', chat), body, build({ registry: deaf })))
        ).toEqual(unsupported)

        for (const registry of [nowhere, new Map()]) {
            const on = build({ registry })

            expect(await code(await request(owner, 'PUT', at('API_TOKEN'), body, on))).toEqual(unsupported)
        }

        for (const connection of [theirs, ids.next(), 'nothing']) {
            expect(await code(await put(owner, 'API_TOKEN', {}, connection))).toEqual([404, 'not_found'])
        }

        expect(await names()).toEqual([])
    })

    it('refuses a value past the fifty one connection of a project keeps', async () => {
        for (let index = 0; index < 50; index++) {
            await seed(`N${index}`)
        }

        expect(await code(await put(owner, 'ONE_MORE'))).toEqual([422, 'secret.limit'])
    })

    it('says nothing of a value, however the request is wrong', async () => {
        const good = { value: MARK, connectionRowVersion: 1, replaces: null }
        const saw = { id: ids.next(), version: 1, fingerprint: '00000000' }
        const bodies: unknown[] = [
            `{"value": "${MARK}`,
            MARK,
            [MARK],
            { ...good, [MARK]: true },
            { [MARK]: MARK },
            { ...good, value: [MARK] },
            { ...good, connectionRowVersion: MARK },
            { ...good, replaces: MARK },
            { ...good, replaces: { ...saw, fingerprint: MARK } },
            { ...good, replaces: { ...saw, id: MARK } },
            { ...good, replaces: { ...saw, [MARK]: 1 } },
            { ...good, value: `${MARK}\ud800` },
            { ...good, value: MARK.repeat(2000) },
            { ...good, value: MARK.repeat(10_000) }
        ]
        const answers: string[] = []
        const statuses: number[] = []
        const note = async (response: Response) => {
            statuses.push(response.status)
            answers.push(await response.text())
        }

        for (const body of bodies) {
            await note(await request(owner, 'PUT', at('API_TOKEN'), body))
        }

        // What was typed as a name is part of the address, which a refusal otherwise repeats.
        await note(await put(owner, MARK))

        expect(statuses).toEqual([...Array(13).fill(422), 413, 422])
        expect(answers.join()).not.toContain(MARK)
        expect(logged.text()).not.toContain(MARK)
        expect(events).toEqual([])
        expect(await names()).toEqual([])
    })

    it('repeats nothing typed in the address of a refusal', async () => {
        // Such as passes for a name.
        const typed = 'SK_LIVE_NEVER_SAY_THIS'
        const body = { value: MARK, connectionRowVersion: 1, replaces: null }
        const builder = await holding('builder')

        // Every name is protected while the draft cannot be read.
        await draft({ actions: 'not a list' })

        const asked: [Who, string, number][] = [
            [builder, at(typed), 403],
            [await holding('viewer'), at(typed), 403],
            [owner, at(typed, typed), 404],
            [owner, at('API_TOKEN', typed), 404],
            [owner, `/projects/${typed}/secrets/${api}/API_TOKEN`, 404]
        ]

        for (const [who, path, status] of asked) {
            const response = await request(who, 'PUT', path, body)

            expect(response.status).toBe(status)
            expect(await response.text()).not.toContain(typed)
        }
    })

    it('neither answers nor logs a failure that quotes the value', async () => {
        const failing = build({
            vault: {
                ...vault,
                seal(_slot, plaintext) {
                    throw new Error(`could not seal ${plaintext}`)
                }
            }
        })
        const body = { value: MARK, connectionRowVersion: 1, replaces: null }
        const response = await request(owner, 'PUT', at('API_TOKEN'), body, failing)

        expect(response.status).toBe(500)
        expect(await response.text()).not.toContain(MARK)
        expect(logged.text()).toContain('a request failed')
        expect(logged.text()).not.toContain(MARK)
    })

    const drop = (who: Who, name: string, value: Value, connection = api) => {
        const query = new URLSearchParams({ ...sawOf(value), version: String(value.version) })

        return request(who, 'DELETE', `${at(name, connection)}?${query}`)
    }

    it('deletes only the value that was seen', async () => {
        const value = await kept('API_TOKEN')

        for (const saw of [
            { ...value, id: ids.next() },
            { ...value, version: 2 },
            { ...value, fingerprint: '00000000' }
        ]) {
            expect(await code(await drop(owner, 'API_TOKEN', saw))).toEqual([409, 'secret.changed'])
        }

        await store.createProject({ id: ids.next(), orgId: org, slug: 'docs', name: 'Docs', now })

        const elsewhere = `/projects/docs/secrets/${api}/API_TOKEN?${new URLSearchParams({
            ...sawOf(value),
            version: '1'
        })}`

        expect(await code(await request(owner, 'DELETE', elsewhere))).toEqual([404, 'not_found'])
        expect((await drop(owner, 'API_TOKEN', value, api.toUpperCase())).status).toBe(204)
        expect(await code(await drop(owner, 'API_TOKEN', value))).toEqual([404, 'not_found'])
        expect(events.map((event) => [event.type, event.version, event.secretId])).toEqual([
            ['secret.written', 1, value.id],
            ['secret.deleted', 1, value.id]
        ])
        expect(await names()).toEqual([])

        // Set again it is another value, which what was seen of the first does not delete.
        await kept('API_TOKEN')
        expect(await code(await drop(owner, 'API_TOKEN', value))).toEqual([409, 'secret.changed'])
    })

    it('is deleted by those who may set it, and by no other', async () => {
        const value = await kept('API_TOKEN')

        for (const who of [person('member'), await holding('deployer'), await holding('viewer')]) {
            expect((await drop(who, 'API_TOKEN', value)).status).toBe(403)
        }

        expect((await drop(person('owner', ids.next()), 'API_TOKEN', value)).status).toBe(404)
        expect((await drop({ id: '', headers: { origin: BASE } }, 'API_TOKEN', value)).status).toBe(401)
        expect((await drop(await holding('builder'), 'API_TOKEN', value)).status).toBe(204)
    })

    it('guards the deletion of a protected name as its setting', async () => {
        await publish()

        const given = await request(owner, 'PATCH', `/connections/${api}`, {
            rowVersion: 1,
            secrets: { PROD_TOKEN: 'the shared one' }
        })

        expect(given.status).toBe(200)

        const value = await kept('PROD_TOKEN', { connectionRowVersion: 2 })
        const record = people.get(owner.id) as Person

        expect(await code(await drop(await holding('builder'), 'PROD_TOKEN', value))).toEqual([
            403,
            'auth.forbidden'
        ])
        record.signedInAt = stale()
        expect(await code(await drop(owner, 'PROD_TOKEN', value))).toEqual([403, 'auth.step_up_required'])
        record.signedInAt = undefined
        expect((await drop(owner, 'PROD_TOKEN', value)).status).toBe(204)
    })

    it('misses no protection of a draft that is published between the reads of a delete', async () => {
        const value = await kept('PROD_TOKEN')
        const builder = await holding('builder')
        const query = new URLSearchParams({ ...sawOf(value), version: '1' })
        const path = `${at('PROD_TOKEN')}?${query}`
        const response = await request(builder, 'DELETE', path, undefined, await publishingBetween())

        expect(await code(response)).toEqual([403, 'auth.forbidden'])
        expect(await names()).toEqual(['PROD_TOKEN'])
    })

    it('judges and changes one name only, whatever id is sent with it', async () => {
        const guarded = await kept('PROD_TOKEN')
        const open = await kept('UNREAD')

        // PROD_TOKEN is read on production by what is published, and the connection keeps none of that name.
        await publish()

        const builder = await holding('builder')
        const admin = await holding('project_admin')

        ;(people.get(admin.id) as Person).signedInAt = stale()

        // The other value's id and version under the name of an open one, with that one's fingerprint.
        const mixed = { ...sawOf(guarded), fingerprint: open.fingerprint }

        for (const who of [builder, admin, owner]) {
            expect(await code(await drop(who, 'UNREAD', mixed))).toEqual([409, 'secret.changed'])
            expect(await code(await put(who, 'UNREAD', { value: 'another', replaces: mixed }))).toEqual([
                409,
                'secret.changed'
            ])
        }

        expect(await (await list(owner)).json()).toMatchObject({
            items: [
                { name: 'PROD_TOKEN', id: guarded.id, version: 1, fingerprint: guarded.fingerprint },
                { name: 'UNREAD', id: open.id, version: 1, fingerprint: open.fingerprint }
            ]
        })
        expect(events.map((event) => event.type)).toEqual(['secret.written', 'secret.written'])
    })

    it('keeps a value the published configuration reads while the connection keeps none of its name', async () => {
        const value = await kept('PROD_TOKEN')
        const unread = await kept('UNREAD')

        await publish()

        expect(await code(await drop(owner, 'PROD_TOKEN', value))).toEqual([409, 'secret.in_use'])
        expect((await drop(owner, 'UNREAD', unread)).status).toBe(204)
        expect(await names()).toEqual(['PROD_TOKEN'])
    })

    it('deletes nothing in an archived project', async () => {
        const value = await kept('API_TOKEN')

        await store.setProjectArchived(org, project, true, now)

        expect(await code(await drop(owner, 'API_TOKEN', value))).toEqual([409, 'project.archived'])
        expect(await names()).toEqual(['API_TOKEN'])
    })

    it('repeats nothing typed in the address of a refused delete', async () => {
        const typed = 'SK_LIVE_NEVER_SAY_THIS'
        const saw = `id=${ids.next()}&version=1&fingerprint=00000000`

        for (const path of [
            at(typed),
            at(typed, typed),
            at('API_TOKEN', typed),
            `/projects/${typed}/secrets/${api}/API_TOKEN`
        ]) {
            const response = await request(owner, 'DELETE', `${path}?${saw}`)

            expect(response.status).toBe(404)
            expect(await response.text()).not.toContain(typed)
        }
    })

    it('says nothing of what a wrong delete sent', async () => {
        const saw = `id=${ids.next()}&version=1&fingerprint=00000000`

        for (const path of [
            `${at('API_TOKEN')}?version=${MARK}`,
            `${at('API_TOKEN')}?id=${MARK}&version=1&fingerprint=${MARK}`,
            `${at(MARK)}?${saw}`
        ]) {
            const response = await request(owner, 'DELETE', path)

            expect(response.status).toBe(422)
            expect(await response.text()).not.toContain(MARK)
        }

        expect(logged.text()).not.toContain(MARK)
    })

    describe('the address of a webhook channel', () => {
        const HOOK = `https://chat.googleapis.com/v1/spaces/AAAA/messages?key=k&token=${MARK}`
        let chat: string

        const channel = (target = 'ROOM_HOOK') => ({
            id: 'releases',
            kind: 'google_chat',
            mode: 'webhook',
            connection: chat,
            target
        })
        const hook = (who: Who, name = 'ROOM_HOOK', body: object = {}) =>
            put(who, name, { value: HOOK, ...body }, chat)
        const remove = (who: Who, value: Value, name = 'ROOM_HOOK') =>
            request(
                who,
                'DELETE',
                `${at(name, chat)}?id=${value.id}&version=${value.version}&fingerprint=${value.fingerprint}`
            )
        const set = async () => {
            const response = await hook(owner)

            expect(response.status).toBe(200)

            return (await response.json()) as Value
        }
        const listing = async (who: Who) => {
            const text = await (await list(who)).text()

            expect(text).not.toContain(MARK)

            return JSON.parse(text) as {
                items: Record<string, unknown>[]
                connections: { id: string; keeps: string; address: string | null; change?: string }[]
                places: { connectionId: string; name: string; change: string }[]
            }
        }
        const changeOf = async (who: Who, name = 'ROOM_HOOK') =>
            (await listing(who)).places.find((place) => place.connectionId === chat && place.name === name)
                ?.change

        beforeEach(async () => {
            chat = await connect('chat', 'google_chat')
        })

        it('is set by a project admin or above, and by no builder, whatever is protected', async () => {
            const builder = await holding('builder')
            const admin = await holding('project_admin')

            const refusal = await (await hook(builder)).json()

            expect(refusal).toMatchObject({
                status: 403,
                code: 'auth.forbidden',
                words: { id: 'auth.forbidden.channel_address' }
            })
            expect((refusal as { detail: string }).detail).toContain('only a project admin of this project')
            expect(await names()).toEqual([])

            // Nothing is protected yet: a sign-in of any age will do.
            ;(people.get(admin.id) as Person).signedInAt = stale()
            const first = await hook(admin)

            expect(first.status).toBe(200)

            const value = (await first.json()) as Value

            expect(await code(await remove(builder, value))).toEqual([403, 'auth.forbidden'])
            expect(
                (await hook(person('admin'), 'ROOM_HOOK', { value: `${HOOK}2`, replaces: sawOf(value) }))
                    .status
            ).toBe(200)
            expect(events.map((event) => [event.type, event.name])).toEqual([
                ['secret.written', 'ROOM_HOOK'],
                ['secret.written', 'ROOM_HOOK']
            ])
            expect(JSON.stringify(events)).not.toContain(MARK)
            expect(logged.text()).not.toContain(MARK)
        })

        it('asks the passkey while any environment is protected, whether a channel reads the name or not', async () => {
            await publish()

            const admin = await holding('project_admin')
            const record = people.get(admin.id) as Person

            record.signedInAt = stale()
            expect(await (await hook(admin)).json()).toMatchObject({
                code: 'auth.step_up_required',
                words: { id: 'auth.step_up_required.address', params: { minutes: 5 } }
            })
            record.lacks = 'passkey'
            expect(await (await hook(admin)).json()).toMatchObject({
                code: 'auth.passkey_required',
                words: { id: 'auth.passkey_required.address' }
            })
            record.lacks = { unavailable: 'no address is configured' }
            expect(await (await hook(admin)).json()).toMatchObject({
                code: 'auth.passkey_unavailable',
                words: { id: 'auth.passkey_unavailable.address' }
            })
            expect(await names()).toEqual([])

            record.signedInAt = undefined
            const value = (await (await hook(admin)).json()) as Value

            record.signedInAt = stale()
            record.lacks = undefined
            expect(await code(await remove(admin, value))).toEqual([403, 'auth.step_up_required'])
        })

        it('is guarded by what an open draft protects, and by a document that cannot be read', async () => {
            const admin = await holding('project_admin')
            ;(people.get(admin.id) as Person).signedInAt = stale()

            await draft(documentWith([], [channel()]))
            expect(await code(await hook(admin))).toEqual([403, 'auth.step_up_required'])

            await store.createProject({ id: ids.next(), orgId: org, slug: 'other', name: 'Other', now })
            const other = (await store.findProject(org, 'other'))?.id as string
            const opened = await store.openDraft({
                id: ids.next(),
                orgId: org,
                projectId: other,
                document: { actions: 'not a list' },
                baseRevisionId: null,
                schemaVersion: SCHEMA_VERSION,
                authorId: owner.id,
                now
            })
            const record = people.get(owner.id) as Person

            expect(opened.created).toBe(true)
            record.signedInAt = stale()

            const unsaid = await request(owner, 'PUT', `/projects/other/secrets/${chat}/ROOM_HOOK`, {
                value: HOOK,
                connectionRowVersion: 1,
                replaces: null
            })

            expect(await code(unsaid)).toEqual([403, 'auth.step_up_required'])
        })

        it('must be such an address: the refusal says what to copy from where, and nothing of the text', async () => {
            for (const value of [
                `https://example.com/${MARK}`,
                `${HOOK} and more`,
                `https://chat.googleapis.com/v1/spaces/AAAA/messages?token=${MARK}`
            ]) {
                const response = await hook(owner, 'ROOM_HOOK', { value })
                const text = await response.text()

                expect(response.status).toBe(422)
                expect(JSON.parse(text)).toMatchObject({
                    code: 'secret.invalid_address',
                    hint: expect.stringContaining('Apps & integrations > Webhooks'),
                    words: {
                        message: [{ id: 'secret.invalid_address' }],
                        hint: [{ id: 'google_chat.webhook_from' }]
                    }
                })
                expect(text).not.toContain(MARK)
            }

            expect(await names()).toEqual([])
            expect(events).toEqual([])
            expect(logged.text()).not.toContain(MARK)
            // The spaces around it are left off where it is posted to.
            expect((await hook(owner, 'ROOM_HOOK', { value: `  ${HOOK}\n` })).status).toBe(200)
        })

        it('is kept under no name the connector declares for a secret of its own', async () => {
            const response = await hook(owner, 'SERVICE_ACCOUNT_KEY')

            expect(await response.json()).toMatchObject({
                status: 422,
                code: 'secret.name_reserved',
                words: { id: 'secret.name_reserved', params: { name: 'SERVICE_ACCOUNT_KEY' } }
            })
            expect(await names()).toEqual([])
        })

        it('is set through no connection the project may not use, and for no archived project', async () => {
            await limit([ids.next()], false, chat)
            expect(await code(await hook(owner, 'ROOM_HOOK', { connectionRowVersion: 2 }))).toEqual([
                403,
                'secret.connection_not_allowed'
            ])

            await store.setProjectArchived(org, project, true, now)
            expect(await code(await hook(owner, 'ROOM_HOOK', { connectionRowVersion: 2 }))).toEqual([
                409,
                'project.archived'
            ])
            expect(await names()).toEqual([])
        })

        it('is deleted where the only published channel of the name has no connection', async () => {
            await publish(
                undefined,
                documentWith([], [{ id: 'dummy', kind: 'webhook', target: 'ROOM_HOOK' }])
            )

            expect((await remove(owner, await set())).status).toBe(204)
        })

        it('is kept while a channel or an action reads it, where a connector has both', async () => {
            const http = CONNECTORS.get('http')
            const google = CONNECTORS.get('google_chat')

            if (!http || !google?.notifier) throw new Error('expected the two connectors')

            const both = build({
                registry: new Map(CONNECTORS).set('http', { ...http, notifier: google.notifier })
            })
            const save = (who: Who, name: string) =>
                request(who, 'PUT', at(name), { value: HOOK, connectionRowVersion: 1, replaces: null }, both)
            const deletion = async (name: string) => {
                const { id, version, fingerprint } = (await (await save(owner, name)).json()) as Value
                const query = `?id=${id}&version=${version}&fingerprint=${fingerprint}`

                return (await request(owner, 'DELETE', `${at(name)}${query}`, undefined, both)).json()
            }
            const channels = [{ ...channel(), connection: api }]

            await publish(undefined, documentWith(undefined, channels))

            // What such a connection keeps is held to the rules of an address.
            expect(await (await save(await holding('builder'), 'ROOM_HOOK')).json()).toMatchObject({
                words: { id: 'auth.forbidden.channel_address' }
            })
            expect(await deletion('ROOM_HOOK')).toMatchObject({
                words: { id: 'secret.in_use_by_channel' }
            })
            expect(await deletion('STAGING_TOKEN')).toMatchObject({
                words: { id: 'secret.in_use', params: { name: 'STAGING_TOKEN' } }
            })
        })

        it('says the connection changed without speaking of an address it does not show', async () => {
            expect(await (await hook(owner, 'ROOM_HOOK', { connectionRowVersion: 7 })).json()).toMatchObject({
                status: 409,
                code: 'connection.changed',
                words: { id: 'connection.changed.secret_address' }
            })
        })

        it('says the same of one that changed between the checks and the write', async () => {
            const renamed = build({
                store: {
                    ...store,
                    writeProjectSecret: async (scope, write) => {
                        await request(owner, 'PATCH', `/connections/${chat}`, {
                            rowVersion: 1,
                            name: 'rooms'
                        })

                        return store.writeProjectSecret(scope, write)
                    }
                }
            })
            const body = { value: HOOK, connectionRowVersion: 1, replaces: null }
            const refused = await request(owner, 'PUT', at('ROOM_HOOK', chat), body, renamed)

            expect(await refused.json()).toMatchObject({
                status: 409,
                words: { id: 'connection.changed.secret_address' }
            })
            expect(await names()).toEqual([])
        })

        it('is listed with the channels that post to it, and tells a builder they cannot change it', async () => {
            await publish(
                undefined,
                documentWith(
                    [],
                    [channel(), channel('SERVICE_ACCOUNT_KEY')].map((each, at) => ({
                        ...each,
                        id: `room-${at}`
                    }))
                )
            )
            await set()

            const builder = await holding('builder')
            const admin = await holding('project_admin')
            const seen = await listing(builder)

            expect(seen.connections.find((each) => each.id === chat)).toMatchObject({
                keeps: 'address',
                address: null,
                allowed: true
            })
            // Only names a value can be kept under.
            expect(seen.places.filter((place) => place.connectionId === chat)).toEqual([
                { connectionId: chat, name: 'ROOM_HOOK', change: 'protected' }
            ])
            expect(seen.items).toEqual([
                expect.objectContaining({
                    connectionId: chat,
                    name: 'ROOM_HOOK',
                    updatedByName: 'owner',
                    updatedByEmail: null
                })
            ])
            expect(await changeOf(admin)).toBe('allowed')
            ;(people.get(admin.id) as Person).signedInAt = stale()
            expect(await changeOf(admin)).toBe('step_up')
        })

        it('tells a builder they cannot change it where nothing is protected either', async () => {
            const admin = await holding('project_admin')
            ;(people.get(admin.id) as Person).signedInAt = stale()
            await set()

            expect(await changeOf(await holding('builder'))).toBe('protected')
            expect(await changeOf(admin)).toBe('allowed')
        })

        it('says of a chat connection who may set an address there, under a name nothing reads too', async () => {
            const builder = await holding('builder')
            const admin = await holding('project_admin')
            ;(people.get(admin.id) as Person).signedInAt = stale()
            const of = async (who: Who) => (await listing(who)).connections.find((each) => each.id === chat)
            const seen = await listing(builder)

            expect(seen.places.filter((place) => place.connectionId === chat)).toEqual([])
            expect(await of(builder)).toMatchObject({ change: 'protected' })
            expect(await of(admin)).toMatchObject({ change: 'allowed' })
            // A value sent by requests is judged by its name, so its connection says nothing.
            expect(seen.connections.find((each) => each.id === api)).not.toHaveProperty('change')

            await publish()

            expect(await of(builder)).toMatchObject({ change: 'protected' })
            expect(await of(admin)).toMatchObject({ change: 'step_up' })
            expect(await of(owner)).toMatchObject({ change: 'allowed' })
        })

        it('is apart from a value of the same name that an action reads', async () => {
            await publish(undefined, documentWith(undefined, [channel('STAGING_TOKEN')]))

            const builder = await holding('builder')

            expect((await put(builder, 'STAGING_TOKEN')).status).toBe(200)
            expect(await code(await hook(builder, 'STAGING_TOKEN'))).toEqual([403, 'auth.forbidden'])

            const { places } = await listing(builder)

            expect(
                places.filter((place) => place.name === 'STAGING_TOKEN').map((place) => place.change)
            ).toEqual(expect.arrayContaining(['allowed', 'protected']))
        })

        it('is kept while a published channel posts to it and the connection keeps none of its name', async () => {
            await publish(undefined, documentWith([], [channel()]))

            const value = await set()

            expect(await (await remove(owner, value)).json()).toMatchObject({
                status: 409,
                code: 'secret.in_use',
                words: { id: 'secret.in_use_by_channel', params: { name: 'ROOM_HOOK' } }
            })

            await publish(undefined, documentWith([]))
            expect((await remove(owner, value)).status).toBe(204)
            expect(events.at(-1)).toMatchObject({ type: 'secret.deleted', connectionId: chat })
        })

        it('is deleted where the connection keeps that name itself, which its channels then use', async () => {
            const given = await request(owner, 'PATCH', `/connections/${chat}`, {
                rowVersion: 1,
                secrets: { ROOM_HOOK: HOOK }
            })

            expect(given.status).toBe(200)
            await publish(undefined, documentWith([], [channel()]))

            const value = (await (
                await hook(owner, 'ROOM_HOOK', { connectionRowVersion: 2 })
            ).json()) as Value

            expect((await remove(owner, value)).status).toBe(204)
        })

        it('is kept through a change of the connection’s settings, and goes with the connection', async () => {
            await set()

            const changed = await request(owner, 'PATCH', `/connections/${chat}`, {
                rowVersion: 1,
                config: { clientEmail: 'bot@acme.iam.gserviceaccount.com' }
            })

            expect(changed.status).toBe(200)
            expect(await names()).toEqual(['ROOM_HOOK'])

            events = []
            expect((await request(owner, 'DELETE', `/connections/${chat}`)).status).toBe(204)
            expect(await names()).toEqual([])
            expect(events).toMatchObject([{ type: 'secret.deleted', name: 'ROOM_HOOK' }])
        })
    })
})
