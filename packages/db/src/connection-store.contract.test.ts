// SPDX-License-Identifier: Apache-2.0
// ConnectionStore contract (.plan/10 §6.1, §6.2): the same scenarios on SQLite, D1 and Postgres. Values here
// stand in for sealed secrets; the store never opens them.

import {
    diffConfig,
    documentHash,
    parseConfig,
    projectConfig,
    SCHEMA_VERSION,
    summarizeChanges
} from '@grantgate/config-model'
import type { NewJob } from '@grantgate/core'
import { type SQL, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
    type ConnectionUpdate,
    isConnectionNameClash,
    type NewConnection,
    type SealedSecretRow
} from './connection-store.ts'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import type { Store } from './store.ts'

/** What a write that moved no address answers. */
const done = (status: string) => ({ status, projectSecrets: [] })

describe.each(harnesses)('ConnectionStore on %s', (_name, make) => {
    let harness: Harness
    let store: Store
    let org: string
    let user: string

    beforeAll(async () => {
        harness = make()
        store = await harness.open()
    })

    afterAll(async () => {
        await store.close()
        await harness.dispose()
    })

    const scenario = (title: string, body: () => Promise<void>) =>
        it(title, async () => {
            org = ids.next()
            user = ids.next()
            await body()
        })

    const sealed = (name: string, version = 1, id = ids.next()): SealedSecretRow => ({
        id,
        name,
        version,
        ciphertext: `v1.nonce.${name}-${version}`,
        wrappedDek: `v1.nonce.dek-${name}-${version}`,
        kekId: 'a1b2c3d4e5f60718',
        fingerprint: `f${version}${name.length}`.padEnd(8, '0').slice(0, 8)
    })

    const connection = (overrides: Partial<NewConnection> = {}): NewConnection => ({
        id: ids.next(),
        orgId: org,
        kind: 'github',
        name: 'GitHub (acme)',
        config: { appId: 12345, owner: 'acme' },
        connectorVersion: '0.1.0',
        createdBy: user,
        now: clock.now(),
        secrets: [sealed('PRIVATE_KEY'), sealed('WEBHOOK_SECRET')],
        ...overrides
    })

    const update = (id: string, overrides: Partial<ConnectionUpdate> = {}) =>
        ({
            id,
            expectedRowVersion: 1,
            movesAddress: false,
            by: user,
            now: clock.now(),
            ...overrides
        }) as ConnectionUpdate

    /** Publishes a project whose source reads through the connection, as the config API does. */
    async function useIn(connectionId: string) {
        const projectId = ids.next()
        const slug = `p-${projectId.slice(-6)}`
        const { config } = parseConfig({
            schemaVersion: SCHEMA_VERSION,
            project: { slug, name: 'Shop' },
            sources: [{ id: 'repo', connection: connectionId, kind: 'github', repo: 'acme/shop' }],
            environments: [{ id: 'production', name: 'Production' }],
            releaseTypes: [
                {
                    id: 'image',
                    name: 'Image',
                    detection: { sources: [{ kind: 'scm_tag', source: 'repo' }] },
                    matching: { tagPattern: { value: 'v*' } }
                }
            ]
        })

        if (!config) {
            throw new Error('expected a valid document')
        }

        await store.createProject({ id: projectId, orgId: org, slug, name: 'Shop', now: clock.now() })

        const opened = await store.openDraft({
            id: ids.next(),
            orgId: org,
            projectId,
            document: config,
            baseRevisionId: null,
            schemaVersion: SCHEMA_VERSION,
            authorId: user,
            now: clock.now()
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
            project: { slug, name: 'Shop', icon: null, color: null, description: null },
            publishedBy: user,
            now: clock.now()
        })

        return { result, projectId }
    }

    scenario('stores a connection with what may be shown of its secrets, never their values', async () => {
        const input = connection()

        await store.createConnection(input)
        const row = await store.getConnection({ orgId: org }, input.id)

        expect(row).toEqual({
            id: input.id,
            orgId: org,
            kind: 'github',
            name: 'GitHub (acme)',
            config: { appId: 12345, owner: 'acme' },
            status: 'pending',
            statusDetail: null,
            statusWords: null,
            connectorVersion: '0.1.0',
            lastCheckedAt: null,
            createdBy: user,
            projectIds: null,
            protectedOnly: false,
            rowVersion: 1,
            createdAt: clock.now(),
            updatedAt: clock.now(),
            secrets: input.secrets.map(({ id, name, version, fingerprint }) => ({
                id,
                name,
                version,
                fingerprint,
                updatedAt: clock.now()
            }))
        })
        expect(JSON.stringify(row)).not.toContain('v1.nonce')
        expect(await store.listConnections({ orgId: org })).toEqual([row])
    })

    // A chat platform calls an address that holds the connection's id and nothing about its organization.
    scenario('finds a connection by its id alone, without its secrets', async () => {
        const input = connection({ kind: 'google_chat' })

        await store.createConnection(input)
        const found = {
            id: input.id,
            orgId: org,
            kind: 'google_chat',
            name: 'GitHub (acme)',
            config: { appId: 12345, owner: 'acme' },
            status: 'pending',
            rowVersion: 1
        }

        expect(await store.getInboundConnection(input.id)).toEqual(found)
        expect(await store.getInboundConnection(input.id.toUpperCase())).toEqual(found)
        expect(await store.getInboundConnection(ids.next())).toBeUndefined()
        expect(await store.getInboundConnection('not-a-uuid')).toBeUndefined()
    })

    scenario('lists by name, each with only its own secrets, and only in its organization', async () => {
        const b = connection({ name: 'b', secrets: [sealed('TOKEN')] })
        const a = connection({ name: 'a', secrets: [] })

        await store.createConnection(b)
        await store.createConnection(a)

        const listed = await store.listConnections({ orgId: org })

        expect(listed.map((row) => [row.name, row.secrets.map((item) => item.name)])).toEqual([
            ['a', []],
            ['b', ['TOKEN']]
        ])

        const other = ids.next()

        expect(await store.listConnections({ orgId: other })).toEqual([])
        expect(await store.getConnection({ orgId: other }, a.id)).toBeUndefined()
        expect(await store.readConnectionSecret({ orgId: other }, b.id, 'TOKEN')).toBeUndefined()
        expect(await store.getConnection({ orgId: org }, 'not-a-uuid')).toBeUndefined()
        expect(await store.listConnections({ orgId: 'not-a-uuid' })).toEqual([])
    })

    scenario(
        'refuses a second connection of the same name in one organization, writing none of it',
        async () => {
            await store.createConnection(connection({ name: 'ci' }))

            const clash = connection({ name: 'ci', secrets: [sealed('OTHER')] })
            const error = await store.createConnection(clash).catch((caught: unknown) => caught)

            expect(isConnectionNameClash(error)).toBe(true)
            expect(await store.readConnectionSecret({ orgId: org }, clash.id, 'OTHER')).toBeUndefined()

            org = ids.next()
            await expect(store.createConnection(connection({ name: 'ci' }))).resolves.toBeUndefined()
        }
    )

    scenario('reads a sealed secret back as written, for the code that opens it', async () => {
        const input = connection()

        await store.createConnection(input)

        expect(await store.readConnectionSecret({ orgId: org }, input.id, 'PRIVATE_KEY')).toEqual({
            connectionRowVersion: 1,
            secret: input.secrets[0]
        })
        // A name it keeps none of still says at which version that is so.
        expect(await store.readConnectionSecret({ orgId: org }, input.id, 'NOPE')).toEqual({
            connectionRowVersion: 1,
            secret: null
        })
        expect(await store.readConnectionSecret({ orgId: org }, 'not-a-uuid', 'PRIVATE_KEY')).toBeUndefined()
    })

    /** Writes past the store, as a hand or another version of Grant might. */
    async function past(statement: SQL) {
        // biome-ignore lint/suspicious/noExplicitAny: Store exposes the dialect's database as unknown.
        const db = store.authDatabase.db as any
        await (store.authDatabase.provider === 'pg' ? db.execute(statement) : db.run(statement))
    }

    const limitsOf = async (id: string) => {
        const row = await store.getConnection({ orgId: org }, id)

        return row && [row.projectIds, row.protectedOnly, row.rowVersion]
    }

    scenario('keeps which projects may use a connection, and whether only for protected ones', async () => {
        const [first, second] = [ids.next(), ids.next()]
        const listed = [first.toUpperCase(), first, second]
        const input = connection({ projectIds: listed, protectedOnly: true })
        await store.createConnection(input)

        expect(await limitsOf(input.id)).toEqual([[first, second], true, 1])
        expect(await store.listConnections({ orgId: org })).toMatchObject([
            { projectIds: [first, second], protectedOnly: true }
        ])
        // A request from a platform is answered without them.
        expect(await store.getInboundConnection(input.id)).not.toHaveProperty('projectIds')

        const change = async (expectedRowVersion: number, over: Partial<ConnectionUpdate>) =>
            (await store.updateConnection({ orgId: org }, update(input.id, { expectedRowVersion, ...over })))
                .status

        expect(await change(1, { name: 'renamed' })).toBe('updated')
        expect(await limitsOf(input.id)).toEqual([[first, second], true, 2])
        // An empty list is no project, and null every one.
        expect(await change(2, { projectIds: [], protectedOnly: false })).toBe('updated')
        expect(await limitsOf(input.id)).toEqual([[], false, 3])
        expect(await change(3, { projectIds: null })).toBe('updated')
        expect(await limitsOf(input.id)).toEqual([null, false, 4])
        expect(await change(3, { projectIds: [first], protectedOnly: true })).toBe('stale')
        expect(await limitsOf(input.id)).toEqual([null, false, 4])
    })

    scenario('a change of limits alone keeps the last test and what projects keep', async () => {
        const input = connection({ kind: 'http' })
        await store.createConnection(input)
        const projectId = ids.next()
        const slug = `p-${projectId.slice(-6)}`
        await store.createProject({ id: projectId, orgId: org, slug, name: 'Shop', now: clock.now() })
        const value = { projectId, connectionId: input.id, connectionRowVersion: 1, by: user }
        const written = { ...value, secret: sealed('TOKEN'), now: clock.now() }
        expect(await store.writeProjectSecret({ orgId: org }, written)).toBe('written')
        const tested = { rowVersion: 1, status: 'ok' as const, detail: null, checkedAt: clock.now() }
        expect(await store.recordConnectionStatus({ orgId: org }, input.id, tested)).toBe(true)
        const before = await store.getConnection({ orgId: org }, input.id)

        const limits = update(input.id, { projectIds: [], protectedOnly: true })
        expect(await store.updateConnection({ orgId: org }, limits)).toEqual(done('updated'))

        expect(await store.getConnection({ orgId: org }, input.id)).toEqual({
            ...before,
            projectIds: [],
            protectedOnly: true,
            rowVersion: 2
        })
        expect(await store.listProjectSecrets({ orgId: org }, projectId)).toHaveLength(1)
    })

    scenario('reads what is not a list of ids as no project, and never as every one', async () => {
        const input = connection()
        await store.createConnection(input)

        for (const stored of ['null', '{}', '"all"', '[1]', 'true']) {
            await past(sql`UPDATE connection SET project_ids = ${stored} WHERE id = ${input.id}`)
            expect([stored, (await limitsOf(input.id))?.[0]]).toEqual([stored, []])
            expect((await store.listConnections({ orgId: org }))[0]?.projectIds).toEqual([])
        }
        // Postgres takes nothing but a boolean; a SQLite column takes any number.
        if (store.authDatabase.provider !== 'pg') {
            await past(sql`UPDATE connection SET protected_only = 2 WHERE id = ${input.id}`)
            expect((await limitsOf(input.id))?.[1]).toBe(true)
        }
    })

    scenario('updates name, config and secrets together, one row version up', async () => {
        const input = connection()

        await store.createConnection(input)
        clock.advance(1000)

        const [key] = input.secrets
        const next = { ...sealed('PRIVATE_KEY', 2, key?.id), kekId: 'ffffffffffffffff' }

        expect(
            await store.updateConnection(
                { orgId: org },
                update(input.id, {
                    name: 'GitHub',
                    config: { appId: 7 },
                    put: [next, sealed('TOKEN')],
                    remove: ['WEBHOOK_SECRET'],
                    now: clock.now()
                })
            )
        ).toEqual(done('updated'))

        const row = await store.getConnection({ orgId: org }, input.id)

        expect(row).toMatchObject({
            name: 'GitHub',
            config: { appId: 7 },
            rowVersion: 2,
            createdAt: input.now,
            updatedAt: clock.now()
        })
        expect(row?.secrets.map(({ name, version }) => [name, version])).toEqual([
            ['PRIVATE_KEY', 2],
            ['TOKEN', 1]
        ])
        expect(await store.readConnectionSecret({ orgId: org }, input.id, 'PRIVATE_KEY')).toEqual({
            connectionRowVersion: 2,
            secret: next
        })
        expect(await store.readConnectionSecret({ orgId: org }, input.id, 'WEBHOOK_SECRET')).toEqual({
            connectionRowVersion: 2,
            secret: null
        })
    })

    scenario('leaves what an update does not name as it was', async () => {
        const input = connection()

        await store.createConnection(input)

        expect(await store.updateConnection({ orgId: org }, update(input.id))).toEqual(done('updated'))
        expect(await store.getConnection({ orgId: org }, input.id)).toMatchObject({
            name: input.name,
            config: input.config,
            rowVersion: 2
        })
        expect(await store.readConnectionSecret({ orgId: org }, input.id, 'PRIVATE_KEY')).toEqual({
            connectionRowVersion: 2,
            secret: input.secrets[0]
        })
    })

    scenario('an update made from an older read writes nothing, not even its secrets', async () => {
        const input = connection()

        await store.createConnection(input)
        expect(await store.updateConnection({ orgId: org }, update(input.id, { name: 'first' }))).toEqual(
            done('updated')
        )

        expect(
            await store.updateConnection(
                { orgId: org },
                update(input.id, {
                    name: 'second',
                    put: [sealed('TOKEN')],
                    remove: ['PRIVATE_KEY']
                })
            )
        ).toEqual(done('stale'))

        const row = await store.getConnection({ orgId: org }, input.id)

        expect(row?.name).toBe('first')
        expect(row?.rowVersion).toBe(2)
        expect(row?.secrets.map((item) => item.name)).toEqual(['PRIVATE_KEY', 'WEBHOOK_SECRET'])
    })

    scenario(
        'an update of a connection that is not there, or is in another organization, is not found',
        async () => {
            const input = connection()

            await store.createConnection(input)

            expect(await store.updateConnection({ orgId: org }, update(ids.next()))).toEqual(
                done('not_found')
            )
            expect(await store.updateConnection({ orgId: ids.next() }, update(input.id))).toEqual(
                done('not_found')
            )
            expect(await store.updateConnection({ orgId: org }, update('not-a-uuid'))).toEqual(
                done('not_found')
            )
            expect((await store.getConnection({ orgId: org }, input.id))?.rowVersion).toBe(1)
        }
    )

    scenario('a rename to a name another connection has is a name clash, and writes nothing', async () => {
        await store.createConnection(connection({ name: 'taken' }))

        const input = connection({ name: 'mine' })

        await store.createConnection(input)

        const error = await store
            .updateConnection({ orgId: org }, update(input.id, { name: 'taken', remove: ['PRIVATE_KEY'] }))
            .catch((caught: unknown) => caught)

        expect(isConnectionNameClash(error)).toBe(true)
        expect(await store.getConnection({ orgId: org }, input.id)).toMatchObject({
            name: 'mine',
            rowVersion: 1
        })
        expect(await store.readConnectionSecret({ orgId: org }, input.id, 'PRIVATE_KEY')).toMatchObject({
            secret: { name: 'PRIVATE_KEY' }
        })
    })

    scenario('deletes a connection with its secrets, only in its organization', async () => {
        const input = connection()
        const kept = connection({ name: 'kept' })

        await store.createConnection(input)
        await store.createConnection(kept)

        expect(await store.deleteConnection({ orgId: ids.next() }, input.id)).toEqual(done('not_found'))
        // In capitals it is the same id, and its secrets go with it.
        expect(await store.deleteConnection({ orgId: org }, input.id.toUpperCase())).toEqual(done('deleted'))
        expect(await store.deleteConnection({ orgId: org }, input.id)).toEqual(done('not_found'))
        expect(await store.deleteConnection({ orgId: org }, 'not-a-uuid')).toEqual(done('not_found'))
        expect(await store.getConnection({ orgId: org }, input.id)).toBeUndefined()
        expect(await store.readConnectionSecret({ orgId: org }, input.id, 'PRIVATE_KEY')).toBeUndefined()
        expect(await store.readConnectionSecret({ orgId: org }, kept.id, 'PRIVATE_KEY')).toMatchObject({
            secret: { name: 'PRIVATE_KEY' }
        })
        expect(await store.secretKekIds()).toEqual(expect.any(Array))
    })

    scenario(
        'reaches a connection and its secrets by an id in capitals, as stored in lower case',
        async () => {
            const input = connection()

            await store.createConnection(input)

            const upper = input.id.toUpperCase()

            expect((await store.getConnection({ orgId: org }, upper))?.id).toBe(input.id)
            expect(await store.readConnectionSecret({ orgId: org }, upper, 'PRIVATE_KEY')).toEqual({
                connectionRowVersion: 1,
                secret: input.secrets[0]
            })
            expect(
                await store.updateConnection(
                    { orgId: org },
                    update(upper, { put: [sealed('TOKEN')], remove: ['WEBHOOK_SECRET'] })
                )
            ).toEqual(done('updated'))
            expect(
                (await store.getConnection({ orgId: org }, input.id))?.secrets.map((item) => item.name)
            ).toEqual(['PRIVATE_KEY', 'TOKEN'])
        }
    )

    scenario('lists what a configuration is checked against, and no settings or secrets', async () => {
        const project = ids.next()
        const b = connection({ name: 'b', projectIds: [project.toUpperCase()], protectedOnly: true })
        const a = connection({ name: 'a', kind: 'google_chat' })

        await store.createConnection(b)
        await store.createConnection(a)

        expect(await store.listConnectionKinds({ orgId: org })).toStrictEqual([
            { id: a.id, kind: 'google_chat', name: 'a', projectIds: null, protectedOnly: false },
            { id: b.id, kind: 'github', name: 'b', projectIds: [project], protectedOnly: true }
        ])
        expect(await store.listConnectionKinds({ orgId: ids.next() })).toEqual([])
        expect(await store.listConnectionKinds({ orgId: 'not-a-uuid' })).toEqual([])
    })

    scenario('keeps a connection a published revision uses, with its secrets', async () => {
        const input = connection()

        await store.createConnection(input)
        const { result, projectId } = await useIn(input.id)

        expect(result).toMatchObject({ published: true })

        const place = { projectId, connectionId: input.id }
        const value = {
            ...place,
            connectionRowVersion: 1,
            secret: sealed('TOKEN'),
            by: user,
            now: clock.now()
        }

        expect(await store.writeProjectSecret({ orgId: org }, value)).toBe('written')
        expect(await store.deleteConnection({ orgId: org }, input.id)).toEqual(done('in_use'))
        expect((await store.listProjectSecrets({ orgId: org }, projectId)).length).toBe(1)
        expect(await store.getConnection({ orgId: org }, input.id)).toBeDefined()
        expect(await store.readConnectionSecret({ orgId: org }, input.id, 'PRIVATE_KEY')).toMatchObject({
            secret: { name: 'PRIVATE_KEY' }
        })
    })

    scenario('publishes nothing that uses a connection deleted after its check', async () => {
        const { result, projectId } = await useIn(ids.next())

        expect(result).toEqual({ published: false, reason: 'connection_missing' })
        expect(await store.getPublished(projectId)).toBeUndefined()
        expect((await store.getProject(projectId))?.publishedRevisionId).toBeNull()
    })

    scenario(
        "publishes nothing that uses another organization's connection, which it can still delete",
        async () => {
            const theirs = connection()

            await store.createConnection(theirs)
            org = ids.next()

            const { result } = await useIn(theirs.id)

            expect(result).toEqual({ published: false, reason: 'connection_missing' })
            expect(await store.deleteConnection({ orgId: theirs.orgId }, theirs.id)).toEqual(done('deleted'))
        }
    )

    scenario('records what a test found without making anyone’s change stale', async () => {
        const input = connection()

        await store.createConnection(input)
        clock.advance(5000)

        expect(
            await store.recordConnectionStatus({ orgId: org }, input.id.toUpperCase(), {
                rowVersion: 1,
                status: 'degraded',
                detail: 'The App is not installed anywhere yet.',
                words: { message: [{ id: 'github.not_installed_anywhere' }] },
                checkedAt: clock.now()
            })
        ).toBe(true)
        expect(await store.getConnection({ orgId: org }, input.id)).toMatchObject({
            status: 'degraded',
            statusDetail: 'The App is not installed anywhere yet.',
            statusWords: { message: [{ id: 'github.not_installed_anywhere' }] },
            lastCheckedAt: clock.now(),
            rowVersion: 1,
            updatedAt: input.now
        })

        // A rename keeps what the test found; it was about the same settings and secrets.
        expect(await store.updateConnection({ orgId: org }, update(input.id, { name: 'after' }))).toEqual(
            done('updated')
        )
        expect((await store.getConnection({ orgId: org }, input.id))?.status).toBe('degraded')

        const result = { rowVersion: 2, status: 'ok' as const, detail: null, checkedAt: clock.now() }

        expect(await store.recordConnectionStatus({ orgId: ids.next() }, input.id, result)).toBe(false)
        expect(await store.recordConnectionStatus({ orgId: org }, 'not-a-uuid', result)).toBe(false)
    })

    // As a server of the version before does in a rolling upgrade, or after going back to it.
    scenario('names nothing once something else has written the detail', async () => {
        const input = connection()
        await store.createConnection(input)
        await store.recordConnectionStatus({ orgId: org }, input.id, {
            rowVersion: 1,
            status: 'error',
            detail: 'The key was refused.',
            words: { id: 'github.app_refused' },
            checkedAt: clock.now()
        })
        const read = async () => {
            const row = await store.getConnection({ orgId: org }, input.id)

            return [row?.statusDetail, row?.statusWords]
        }
        expect(await read()).toEqual(['The key was refused.', { id: 'github.app_refused' }])

        for (const detail of ['Another sentence.', null]) {
            await past(sql`UPDATE connection SET status_detail = ${detail} WHERE id = ${input.id}`)
            expect(await read()).toEqual([detail, null])
        }
        // Words stored with no detail beside them name no sentence.
        await past(sql`UPDATE connection SET status_words = '{"words":{"id":"x"}}' WHERE id = ${input.id}`)
        expect(await read()).toEqual([null, null])
    })

    scenario('records nothing a test found about a version since changed', async () => {
        const input = connection()

        await store.createConnection(input)
        expect(
            await store.updateConnection(
                { orgId: org },
                update(input.id, { put: [sealed('WEBHOOK_SECRET', 2, input.secrets[1]?.id)] })
            )
        ).toEqual(done('updated'))
        expect(
            await store.recordConnectionStatus({ orgId: org }, input.id, {
                rowVersion: 1,
                status: 'error',
                detail: 'Refused.',
                checkedAt: clock.now()
            })
        ).toBe(false)
        expect((await store.getConnection({ orgId: org }, input.id))?.status).toBe('pending')
    })

    scenario('puts the status back to pending when settings or secrets change', async () => {
        for (const change of [{ config: { appId: 8 } }, { remove: ['WEBHOOK_SECRET'] }]) {
            const input = connection({ name: `changed ${Object.keys(change)[0]}` })

            await store.createConnection(input)
            await store.recordConnectionStatus({ orgId: org }, input.id, {
                rowVersion: 1,
                status: 'error',
                detail: 'The key was refused.',
                words: { id: 'github.app_refused' },
                checkedAt: clock.now()
            })
            expect(await store.updateConnection({ orgId: org }, update(input.id, change))).toEqual(
                done('updated')
            )
            expect(await store.getConnection({ orgId: org }, input.id)).toMatchObject({
                status: 'pending',
                statusDetail: null,
                statusWords: null,
                lastCheckedAt: null
            })
        }
    })

    scenario('lists what is due a health check in every organization, longest unchecked first', async () => {
        const kind = `kind-${org.slice(-8)}`
        const queued = { prefix: 'conn:', suffix: ':health' }
        const other = `other-${org.slice(-8)}`
        const start = clock.now()
        const never = connection({ kind, name: 'never' })
        const elsewhere = connection({ kind, name: 'elsewhere', orgId: ids.next() })
        const early = connection({ kind, name: 'early' })
        const late = connection({ kind, name: 'late' })
        const otherKind = connection({ kind: other, name: 'other kind' })

        for (const item of [never, elsewhere, early, late, otherKind]) {
            await store.createConnection(item)
        }

        const check = async (item: NewConnection, at: Date) =>
            store.recordConnectionStatus({ orgId: item.orgId }, item.id, {
                rowVersion: 1,
                status: 'ok',
                detail: null,
                checkedAt: at
            })

        await check(late, new Date(start.getTime() + 10_000))
        await check(early, start)

        const due = async (before: number, kinds: string[], limit = 10) =>
            (
                await store.connectionsToCheck({
                    before: new Date(start.getTime() + before),
                    kinds,
                    limit,
                    unlessQueued: queued
                })
            ).map((item) => item.id)

        expect(await due(5000, [kind])).toEqual([never.id, elsewhere.id, early.id])
        expect(await due(0, [kind])).toEqual([never.id, elsewhere.id])
        expect(await due(20_000, [kind])).toEqual([never.id, elsewhere.id, early.id, late.id])
        expect(await due(20_000, [kind], 3)).toEqual([never.id, elsewhere.id, early.id])
        expect(await due(20_000, [kind, other])).toContain(otherKind.id)
        expect(await due(20_000, [])).toEqual([])
        expect(
            await store.connectionsToCheck({
                before: new Date(start.getTime() + 5000),
                kinds: [kind],
                limit: 1,
                unlessQueued: queued
            })
        ).toEqual([{ id: never.id, orgId: org, rowVersion: 1 }])

        // A change since the last check is not checked yet: due at once, with the never checked.
        expect(
            await store.updateConnection({ orgId: org }, update(late.id, { config: { appId: 9 } }))
        ).toEqual(done('updated'))
        expect(await due(5000, [kind])).toEqual([never.id, elsewhere.id, late.id, early.id])

        // One with a check already queued is not counted again; a job of another kind does not hide it.
        const job = (id: string, dedupeKey: string, type = 'connection.health') => ({
            id,
            orgId: org,
            type: type as NewJob['type'],
            payload: {},
            runAt: clock.now(),
            dedupeKey
        })
        const healthJob = ids.next()

        await store.enqueue(job(healthJob, `conn:${never.id}:health`))
        await store.enqueue(job(ids.next(), `conn:${late.id}:other`, 'connection.other'))
        expect(await due(5000, [kind])).toEqual([elsewhere.id, late.id, early.id])

        // Once it has run, the connection is due again if its check is still old.
        const claimed = await store.claimJobs('w1', 10, clock.now(), ['connection.health'])

        expect(claimed.map((item) => item.id)).toEqual([healthJob])
        expect(await due(5000, [kind])).toEqual([elsewhere.id, late.id, early.id])
        await store.completeJob({ id: healthJob, worker: 'w1', attempts: 1 }, clock.now())
        expect(await due(5000, [kind])).toEqual([never.id, elsewhere.id, late.id, early.id])
    })

    scenario('names every key that wrapped a stored secret, once', async () => {
        await store.createConnection(
            connection({ secrets: [sealed('A'), { ...sealed('B'), kekId: '0000000000000001' }] })
        )

        const kekIds = await store.secretKekIds()

        expect(kekIds).toEqual([...new Set(kekIds)].sort())
        expect(kekIds).toEqual(expect.arrayContaining(['0000000000000001', 'a1b2c3d4e5f60718']))
    })

    scenario('refuses a secret whose name is not an upper-case variable name', async () => {
        for (const name of ['lower', '1START', 'HAS-DASH', 'A'.repeat(65), '']) {
            await expect(
                store.createConnection(connection({ name: `bad ${name}`, secrets: [sealed(name)] }))
            ).rejects.toThrow()
        }

        await expect(
            store.createConnection(connection({ name: 'longest', secrets: [sealed('A'.repeat(64))] }))
        ).resolves.toBeUndefined()
    })
})
