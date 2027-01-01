// SPDX-License-Identifier: Apache-2.0
// Setting who may use a connection over HTTP, on SQLite: who may set it, who may loosen it, who is told what
// of it, and what is told before it is tightened.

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
import { openSqlite, type ProjectRow, type Store } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fakeAuth, type Person, seatMember } from './auth.fixtures.ts'
import { PROJECTS_READ, stoppedUses } from './connection-limit-writes.ts'
import type { ConnectionEvent, ConnectionLimitEvent } from './connections.ts'
import { createDescribedApp as createApp } from './openapi.fixtures.ts'
import type { ProjectSecretEvent } from './project-secret-event.ts'
import { createSecretVault } from './secret-vault.ts'

const BASE = 'https://grant.test'
const now = new Date('2026-12-31T10:00:00Z')
const clock = { now: () => now }
const ids = uuidv7Generator(clock)
const vault = createSecretVault([Buffer.alloc(32, 7).toString('base64')])
const MINUTES = 60_000

/** A project whose actions and channel go through `connection`: one to both environments, one to staging. */
const documentOf = (slug: string, connection: string, actions = ['deploy', 'cleanup']) => ({
    schemaVersion: SCHEMA_VERSION,
    project: { slug, name: slug, defaultChannel: 'team' },
    environments: [
        { id: 'staging', name: 'Staging' },
        { id: 'production', name: 'Production', protected: true }
    ],
    releaseTypes: [
        {
            id: 'web',
            name: 'Web',
            detection: { sources: [{ kind: 'api' }] },
            matching: { tagPattern: { value: 'v*' } }
        }
    ],
    channels: [{ id: 'team', kind: 'google_chat', connection, target: 'spaces/AAAA' }],
    actions: actions.map((id) => ({
        id,
        label: id,
        availability: {
            releaseTypes: ['web'],
            environments: id === 'cleanup' ? ['staging'] : ['staging', 'production']
        },
        executor: { kind: 'http.request', connection, config: { path: '/run' } }
    }))
})

interface View {
    id: string
    rowVersion: number
    projectIds?: string[] | null
    protectedOnly: boolean
}

interface Told {
    code: string
    confirm: string
    stops: {
        projects: { slug: string; uses: { kind: string; id: string; environments?: string[] }[] }[]
        unread: number
        keptSecretProjects: number
    }
}

describe('who may use a connection, over HTTP', () => {
    let dir: string
    let store: Store
    let app: ReturnType<typeof createApp>
    let people: Map<string, Person>
    let events: (ConnectionEvent | ConnectionLimitEvent | ProjectSecretEvent)[]
    let org: string
    let owner: Who

    type Who = { id: string; headers: Record<string, string> }

    const person = (role: string): Who => {
        const id = ids.next()

        people.set(id, { id, active: org, roles: { [org]: role } })
        seatMember(store, { id: ids.next(), userId: id, organizationId: org, role })
        return { id, headers: { cookie: `__Host-grant_session=${id}`, origin: BASE } }
    }

    /** The same person, signed in longer ago than a change that needs a passkey confirmation allows. */
    const stale = (who: Who) => {
        const found = people.get(who.id) as Person
        found.signedInAt = new Date(now.getTime() - 6 * MINUTES)
        return who
    }

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'grant-limits-'))
        store = openSqlite(join(dir, 'grant.db'))
        people = new Map()
        events = []
        org = ids.next()
        owner = person('owner')
        app = createApp({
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
                projects: { store, clock, ids },
                connections: { store, vault, clock, ids, onEvent: (event) => events.push(event) }
            }
        })
    })

    afterEach(async () => {
        await store.close()
        rmSync(dir, { recursive: true, force: true })
    })

    const call = (who: Who, method: string, path: string, body?: unknown) =>
        app.request(`${BASE}/api/v1/connections${path}`, {
            method,
            headers: { ...who.headers, 'content-type': 'application/json' },
            ...(body !== undefined && { body: JSON.stringify(body) })
        })

    const create = (who: Who, more: object = {}) =>
        call(who, 'POST', '', {
            kind: 'http',
            name: `Target ${ids.next()}`,
            config: { baseUrl: 'https://api.example.com' },
            ...more
        })

    const created = async (more: object = {}) => {
        const response = await create(owner, more)

        expect(response.status).toBe(201)
        return (await response.json()) as View
    }

    const stored = async (id: string) => {
        const row = await store.getConnection({ orgId: org }, id)

        return row && { projectIds: row.projectIds, protectedOnly: row.protectedOnly, v: row.rowVersion }
    }

    const patch = async (who: Who, id: string, body: object) =>
        call(who, 'PATCH', `/${id}`, { rowVersion: (await stored(id))?.v, ...body })

    const codeOf = async (response: Response) => ((await response.json()) as { code: string }).code

    const project = async (slug: string, organization = org) => {
        const id = ids.next()

        await store.createProject({ id, orgId: organization, slug, name: slug, now })
        return id
    }

    it('records a change that was saved, though the connection is deleted right after', async () => {
        const { id } = await created({ protectedOnly: true })
        const write = store.updateConnection
        events.length = 0
        store.updateConnection = async (scope, update) => {
            const result = await write(scope, update)
            await store.deleteConnection(scope, id)
            return result
        }

        expect((await patch(owner, id, { protectedOnly: false })).status).toBe(404)
        expect(events).toMatchObject([
            { type: 'connection.limited', protectedOnly: { before: true, after: false } }
        ])
    })

    const publish = async (projectId: string, document: object) => {
        const { config, issues } = parseConfig(document)

        if (!config) throw new Error(JSON.stringify(issues))
        const id = ids.next()
        const published = await store.getPublished(projectId)

        await store.openDraft({
            id,
            orgId: org,
            projectId,
            document,
            baseRevisionId: published?.id ?? null,
            schemaVersion: SCHEMA_VERSION,
            authorId: owner.id,
            now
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
                project: {
                    slug: config.project.slug,
                    name: config.project.name,
                    icon: null,
                    color: null,
                    description: null
                },
                publishedBy: owner.id,
                now
            })
        ).toMatchObject({ published: true })
    }

    /** A connection that the published configurations of `web` and `api` use. */
    const inUse = async () => {
        const { id } = await created()
        const web = await project('web')
        const api = await project('api')

        await publish(web, documentOf('web', id))
        await publish(api, documentOf('api', id, ['deploy']))
        events = []

        return { id, web, api }
    }

    const told = async (response: Response) => {
        expect(response.status).toBe(409)
        const body = (await response.json()) as Told

        expect(body.code).toBe('connection.limits_stop_uses')
        return body
    }
    const listed = (body: Told) =>
        body.stops.projects.map(({ slug, uses }) => [
            slug,
            uses.map(({ kind, id, environments }) => [kind, id, ...(environments ? [environments] : [])])
        ])

    it('creates one with limits, kept once each in small letters, and records them', async () => {
        const web = await project('web')
        const view = await created({ projectIds: [web.toUpperCase(), web], protectedOnly: true })

        expect(view).toMatchObject({ projectIds: [web], protectedOnly: true })
        expect(events.map((event) => event.type)).toEqual(['connection.created', 'connection.limited'])
        expect(events[1]).toMatchObject({
            connectionId: view.id,
            actor: `user:${owner.id}`,
            projects: { before: null, after: [{ id: web, slug: 'web' }] },
            protectedOnly: { before: false, after: true }
        })

        // Without any, nothing is recorded of limits.
        events = []
        expect(await created()).toMatchObject({ projectIds: null, protectedOnly: false })
        expect(events.map((event) => event.type)).toEqual(['connection.created'])
    })

    it('tells who manages connections the projects listed, and other members only what a picker needs', async () => {
        const web = await project('web')
        const { id } = await created({ projectIds: [web], protectedOnly: true })

        for (const who of [owner, person('admin')]) {
            expect(await (await call(who, 'GET', `/${id}`)).json()).toMatchObject({ projectIds: [web] })
        }
        const member = person('member')

        for (const path of ['', `/${id}`, '?project=web']) {
            const text = await (await call(member, 'GET', path)).text()

            expect(text).not.toContain('projectIds')
            expect(text).not.toContain(web)
            expect(text).toContain('"protectedOnly":true')
        }
    })

    it('refuses a list that names what is no project of the organization, naming it', async () => {
        const theirs = await project('theirs', ids.next())
        const nothing = ids.next()
        const web = await project('web')
        const { id } = await created({ projectIds: [web] })

        for (const response of [
            await create(owner, { projectIds: [web, theirs, nothing] }),
            await patch(owner, id, { projectIds: [web, theirs, nothing] })
        ]) {
            expect(response.status).toBe(422)
            expect(await response.json()).toMatchObject({
                errors: [
                    {
                        pointer: '/projectIds/1',
                        code: 'unknown_project',
                        message: expect.stringContaining(theirs)
                    },
                    { pointer: '/projectIds/2', message: expect.stringContaining(nothing) }
                ]
            })
        }
        expect(await stored(id)).toMatchObject({ projectIds: [web], v: 1 })
        expect(await store.listConnections({ orgId: org })).toHaveLength(1)

        for (const projectIds of [['web'], Array.from({ length: 1001 }, () => web), 'all']) {
            expect((await patch(owner, id, { projectIds })).status).toBe(422)
        }
    })

    it('takes an archived project in a list, and none as a list that allows nothing', async () => {
        const web = await project('web')
        const old = await project('old')
        await store.setProjectArchived(org, old, true, now)
        const { id } = await created({ projectIds: [web, old] })

        expect((await patch(owner, id, { projectIds: [old] })).status).toBe(200)
        expect((await patch(owner, id, { projectIds: [] })).status).toBe(200)
        expect(await stored(id)).toMatchObject({ projectIds: [] })
    })

    it('changes nothing, and asks nothing, for the limits it has already', async () => {
        const web = await project('web')
        const api = await project('api')
        const { id } = await created({ projectIds: [web, api], protectedOnly: true })
        events = []

        const response = await patch(stale(owner), id, {
            projectIds: [api.toUpperCase(), web, web],
            protectedOnly: true
        })

        expect(response.status).toBe(200)
        expect(await stored(id)).toMatchObject({ v: 1 })
        expect(events).toEqual([])
    })

    it.each<[string, (web: string, api: string) => object]>([
        ['every project in place of a list', () => ({ projectIds: null })],
        ['a project more', (web, api) => ({ projectIds: [web, api] })],
        ['another project in place of one', (_, api) => ({ projectIds: [api] })],
        ['protected only turned off', () => ({ protectedOnly: false })]
    ])('asks for a passkey confirmation for %s', async (_, change) => {
        const web = await project('web')
        const api = await project('api')
        const { id } = await created({ projectIds: [web], protectedOnly: true })
        events = []
        const who = stale(owner)

        const refused = await patch(who, id, change(web, api))

        expect(refused.status).toBe(403)
        expect(await refused.json()).toMatchObject({
            code: 'auth.step_up_required',
            words: { id: 'auth.step_up_required.limits' }
        })
        const found = people.get(who.id) as Person
        found.lacks = 'passkey'
        expect(await codeOf(await patch(who, id, change(web, api)))).toBe('auth.passkey_required')
        found.lacks = { unavailable: 'no address is configured' }
        expect(await (await patch(who, id, change(web, api))).json()).toMatchObject({
            code: 'auth.passkey_unavailable',
            words: { id: 'auth.passkey_unavailable.limits' }
        })
        expect(await stored(id)).toMatchObject({ projectIds: [web], protectedOnly: true, v: 1 })
        expect(events).toEqual([])

        // Confirmed just now, it is saved.
        delete found.signedInAt
        expect((await patch(who, id, change(web, api))).status).toBe(200)
        expect(events.map((event) => event.type)).toEqual(['connection.limited'])
    })

    it('asks no confirmation to tighten, nor to create with limits', async () => {
        const web = await project('web')
        const who = stale(owner)
        const { id } = (await (await create(who, { projectIds: [web] })).json()) as View
        const open = await created()

        // From every project to a list, and protected only turned on.
        expect((await patch(who, open.id, { projectIds: [web], protectedOnly: true })).status).toBe(200)
        expect(await stored(open.id)).toMatchObject({ projectIds: [web], protectedOnly: true })
        expect((await patch(who, id, { projectIds: [] })).status).toBe(200)
    })

    it('lets no one but who manages connections set them, and no token reaches the route', async () => {
        const { id } = await created()
        const bearer = { id: '', headers: { authorization: 'Bearer grant_ci_0123456789', origin: BASE } }

        for (const [who, status] of [
            [person('member'), 403],
            [bearer, 401]
        ] as const) {
            expect((await create(who, { projectIds: [] })).status).toBe(status)
            expect((await patch(who, id, { projectIds: [] })).status).toBe(status)
        }
        expect(await stored(id)).toMatchObject({ projectIds: null, v: 1 })
    })

    it('refuses limits made from an older read', async () => {
        const web = await project('web')
        const { id } = await created({ projectIds: [web] })
        expect((await patch(owner, id, { projectIds: [] })).status).toBe(200)

        const late = await call(owner, 'PATCH', `/${id}`, { rowVersion: 1, projectIds: null })

        expect(late.status).toBe(409)
        expect(await codeOf(late)).toBe('connection.changed')
        expect(await stored(id)).toMatchObject({ projectIds: [] })
    })

    it('asks of a new address and of limits each by its own rule', async () => {
        const web = await project('web')
        const { id } = await created({ projectIds: [web] })
        await store.writeProjectSecret(
            { orgId: org },
            {
                projectId: web,
                connectionId: id,
                connectionRowVersion: 1,
                secret: {
                    id: ids.next(),
                    name: 'TOKEN',
                    version: 1,
                    ciphertext: 'v1.nonce.value',
                    wrappedDek: 'v1.nonce.dek',
                    kekId: 'a1b2c3d4e5f60718',
                    fingerprint: '0a1b2c3d'
                },
                by: owner.id,
                now
            }
        )
        const config = { baseUrl: 'https://moved.example.com' }
        events = []

        // Tighter limits need no passkey and say nothing of the values the new address removes.
        expect(await codeOf(await patch(owner, id, { config, projectIds: [] }))).toBe(
            'connection.project_secrets'
        )
        // Looser ones need the passkey, whatever was confirmed of the address.
        const looser = { config, projectIds: null, confirmRemovedProjectSecrets: 1 }
        expect(await codeOf(await patch(stale(owner), id, looser))).toBe('auth.step_up_required')
        expect(await stored(id)).toMatchObject({ projectIds: [web], v: 1 })
        expect(events).toEqual([])

        const both = { config, projectIds: [], confirmRemovedProjectSecrets: 1 }
        expect((await patch(owner, id, both)).status).toBe(200)
        expect(events.map((event) => event.type).sort()).toEqual([
            'connection.limited',
            'connection.updated',
            'secret.deleted'
        ])
    })

    it('tells what leaving a project out stops of what is published, and saves once that is said', async () => {
        const { id, web, api } = await inUse()

        const body = await told(await patch(owner, id, { projectIds: [api] }))

        expect(listed(body)).toEqual([
            [
                'web',
                [
                    ['action', 'deploy'],
                    ['action', 'cleanup'],
                    ['channel', 'team']
                ]
            ]
        ])
        expect(body.stops).toMatchObject({ unread: 0, keptSecretProjects: 0 })
        expect(await stored(id)).toMatchObject({ projectIds: null, v: 1 })
        expect(events).toEqual([])

        const saved = await patch(owner, id, { projectIds: [api], confirmStoppedUses: body.confirm })

        expect(saved.status).toBe(200)
        expect(await stored(id)).toMatchObject({ projectIds: [api], v: 2 })
        expect(events).toEqual([
            expect.objectContaining({
                type: 'connection.limited',
                projects: { before: null, after: [{ id: api, slug: 'api' }] }
            })
        ])
        expect(events[0]).not.toHaveProperty('protectedOnly')

        // What is stopped already is not told of again: only what `api` still sends.
        expect(listed(await told(await patch(owner, id, { projectIds: [] })))).toEqual([
            [
                'api',
                [
                    ['action', 'deploy'],
                    ['channel', 'team']
                ]
            ]
        ])
        expect(web).toBeDefined()
    })

    it('counts the projects that keep a secret value which would be sent nowhere', async () => {
        const { id, web, api } = await inUse()
        for (const projectId of [web, api]) {
            await store.writeProjectSecret(
                { orgId: org },
                {
                    projectId,
                    connectionId: id,
                    connectionRowVersion: 1,
                    secret: {
                        id: ids.next(),
                        name: 'TOKEN',
                        version: 1,
                        ciphertext: 'v1.nonce.value',
                        wrappedDek: 'v1.nonce.dek',
                        kekId: 'a1b2c3d4e5f60718',
                        fingerprint: '0a1b2c3d'
                    },
                    by: owner.id,
                    now
                }
            )
        }

        expect((await told(await patch(owner, id, { projectIds: [api] }))).stops.keptSecretProjects).toBe(1)
        expect((await told(await patch(owner, id, { projectIds: [] }))).stops.keptSecretProjects).toBe(2)
        // Protected only sends a kept value still, to a protected environment.
        expect((await told(await patch(owner, id, { protectedOnly: true }))).stops.keptSecretProjects).toBe(0)
    })

    it('tells what turning protected only on stops: actions, and never channels', async () => {
        const { id } = await inUse()

        const body = await told(await patch(owner, id, { protectedOnly: true }))

        expect(listed(body)).toEqual([
            ['api', [['action', 'deploy', ['staging']]]],
            [
                'web',
                [
                    ['action', 'deploy', ['staging']],
                    ['action', 'cleanup']
                ]
            ]
        ])
        expect(
            (await patch(owner, id, { protectedOnly: true, confirmStoppedUses: body.confirm })).status
        ).toBe(200)
    })

    it('tells only of what went through until now, and of a use that is left nowhere as a whole', async () => {
        const { id, api } = await inUse()
        const document = documentOf('api', id, ['deploy'])
        const deploy = document.actions[0]
        if (deploy) deploy.executor.connection = (await created()).id
        await publish(api, document)
        const only = await told(await patch(owner, id, { protectedOnly: true }))
        await patch(owner, id, { protectedOnly: true, confirmStoppedUses: only.confirm })

        // `cleanup` and `deploy` on staging were lost already, so what stops now of `deploy` is all that was
        // left; the action of `api` goes through another connection.
        expect(listed(await told(await patch(owner, id, { projectIds: [] })))).toEqual([
            ['api', [['channel', 'team']]],
            [
                'web',
                [
                    ['action', 'deploy'],
                    ['channel', 'team']
                ]
            ]
        ])
    })

    it('asks again where what would stop is something else than was told', async () => {
        const { id, api } = await inUse()
        const first = await told(await patch(owner, id, { projectIds: [] }))

        await publish(api, documentOf('api', id, ['deploy', 'cleanup']))
        const second = await told(
            await patch(owner, id, { projectIds: [], confirmStoppedUses: first.confirm })
        )

        expect(second.confirm).not.toBe(first.confirm)
        expect(await stored(id)).toMatchObject({ projectIds: null, v: 1 })
        expect((await patch(owner, id, { projectIds: [], confirmStoppedUses: second.confirm })).status).toBe(
            200
        )
    })

    it('tells nothing of archived projects, drafts, or a connection nothing published uses', async () => {
        const { id, web, api } = await inUse()
        // `web` moved off it; `api` is archived; `draft` was never published.
        await publish(web, documentOf('web', (await created()).id))
        await store.setProjectArchived(org, api, true, now)
        const draft = await project('draft')
        await store.openDraft({
            id: ids.next(),
            orgId: org,
            projectId: draft,
            document: documentOf('draft', id),
            baseRevisionId: null,
            schemaVersion: SCHEMA_VERSION,
            authorId: owner.id,
            now
        })

        expect((await patch(owner, id, { projectIds: [], protectedOnly: true })).status).toBe(200)
    })

    it('refuses a yes given to the connection as it was before another change', async () => {
        const { id } = await inUse()
        const body = await told(await patch(owner, id, { projectIds: [] }))
        expect((await patch(owner, id, { name: 'renamed' })).status).toBe(200)

        const late = await call(owner, 'PATCH', `/${id}`, {
            rowVersion: 1,
            projectIds: [],
            confirmStoppedUses: body.confirm
        })

        expect(late.status).toBe(409)
        expect(await codeOf(late)).toBe('connection.changed')
        expect(await stored(id)).toMatchObject({ projectIds: null })
    })

    it('asks a yes to what a new address removes, and one to what tighter limits stop', async () => {
        const { id, web } = await inUse()
        await store.writeProjectSecret(
            { orgId: org },
            {
                projectId: web,
                connectionId: id,
                connectionRowVersion: 1,
                secret: {
                    id: ids.next(),
                    name: 'TOKEN',
                    version: 1,
                    ciphertext: 'v1.nonce.value',
                    wrappedDek: 'v1.nonce.dek',
                    kekId: 'a1b2c3d4e5f60718',
                    fingerprint: '0a1b2c3d'
                },
                by: owner.id,
                now
            }
        )
        const change = { config: { baseUrl: 'https://moved.example.com' }, projectIds: [] }

        const limits = await told(await patch(owner, id, { ...change, confirmRemovedProjectSecrets: 1 }))
        const address = await patch(owner, id, { ...change, confirmStoppedUses: limits.confirm })

        expect(await codeOf(address)).toBe('connection.project_secrets')
        expect(await stored(id)).toMatchObject({ projectIds: null, v: 1 })

        events = []
        const both = { ...change, confirmStoppedUses: limits.confirm, confirmRemovedProjectSecrets: 1 }
        expect((await patch(owner, id, both)).status).toBe(200)
        expect(events.map((event) => event.type).sort()).toEqual([
            'connection.limited',
            'connection.updated',
            'secret.deleted'
        ])
    })

    // The bound on the work: what is past it is counted, and still asked about.
    it('reads so many published configurations for one answer, and counts the rest', async () => {
        const connectionId = ids.next()
        const projects: ProjectRow[] = Array.from({ length: PROJECTS_READ + 3 }, (_, at) => ({
            id: ids.next(),
            orgId: org,
            slug: `p${String(at).padStart(3, '0')}`,
            name: 'P',
            publishedRevisionId: `r-${at}`,
            revisionSeq: 1,
            archived: false
        }))
        const using = [...projects]
        let through = connectionId
        let read = 0
        const reads = {
            connectionUsages: async () => using.map(({ id }) => ({ projectId: id, path: '' })),
            getPublished: async () => {
                read += 1
                return { document: documentOf('web', through, ['deploy']) } as never
            },
            projectsKeeping: async () => []
        }
        const open = { projectIds: null, protectedOnly: false }
        const shut = { projectIds: [], protectedOnly: false }
        const of = (all: ProjectRow[]) => stoppedUses(reads, { orgId: org }, connectionId, all, open, shut)

        const found = await of(projects)

        expect(read).toBe(PROJECTS_READ)
        expect(found?.stops.projects).toHaveLength(PROJECTS_READ)
        expect(found?.stops.unread).toBe(3)
        // A publish of one that was not read asks again too.
        const published = projects.map((each, at) =>
            at === PROJECTS_READ + 1 ? { ...each, publishedRevisionId: 'r-new' } : each
        )
        expect((await of(published))?.confirm).not.toBe(found?.confirm)
        // One that does not use the connection is not looked at, nor counted.
        const another = { ...(projects[0] as ProjectRow), id: ids.next(), slug: 'zz' }
        expect((await of([...projects, another]))?.stops.unread).toBe(3)
        // Nothing found in what was read says nothing of what was not.
        through = ids.next()
        expect((await of(projects))?.stops).toMatchObject({ projects: [], unread: 3 })
    })
})
