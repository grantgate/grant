// SPDX-License-Identifier: Apache-2.0
// ProjectSecretStore contract: the same scenarios on SQLite, D1 and Postgres. Values here
// stand in for sealed secrets; the store never opens them.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { SealedSecretRow } from './connection-store.ts'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import { MAX_PROJECT_SECRETS, type ProjectSecretWrite, projectSecretScope } from './project-secret-store.ts'
import type { Store } from './store.ts'

describe.each(harnesses)('ProjectSecretStore on %s', (_name, make) => {
    let harness: Harness
    let store: Store
    let org: string
    let user: string
    let shop: string
    let docs: string
    let api: string
    let cdn: string

    beforeAll(async () => {
        harness = make()
        store = await harness.open()
    })

    afterAll(async () => {
        await store.close()
        await harness.dispose()
    })

    const project = async (orgId = org) => {
        const id = ids.next()

        await store.createProject({ id, orgId, slug: `p-${id.slice(-8)}`, name: 'Shop', now: clock.now() })

        return id
    }

    const connection = async (name: string, orgId = org) => {
        const id = ids.next()

        await store.createConnection({
            id,
            orgId,
            kind: 'http',
            name,
            config: { baseUrl: `https://${name}.example.com` },
            connectorVersion: '0.1.0',
            createdBy: user,
            now: clock.now(),
            secrets: []
        })

        return id
    }

    /** An organization with two projects and two connections. */
    const scenario = (title: string, body: () => Promise<void>) =>
        it(title, async () => {
            org = ids.next()
            user = ids.next()
            shop = await project()
            docs = await project()
            api = await connection('api')
            cdn = await connection('cdn')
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

    const writing = (
        secret: SealedSecretRow,
        over: Partial<ProjectSecretWrite> = {}
    ): ProjectSecretWrite => ({
        projectId: shop,
        connectionId: api,
        connectionRowVersion: 1,
        secret,
        by: user,
        now: clock.now(),
        ...over
    })

    const write = (secret: SealedSecretRow, over?: Partial<ProjectSecretWrite>) =>
        store.writeProjectSecret({ orgId: org }, writing(secret, over))

    const read = (name: string, projectId = shop, connectionId = api, orgId = org) =>
        store.readProjectSecret({ orgId }, { projectId, connectionId, name })

    const names = async (projectId = shop) =>
        (await store.listProjectSecrets({ orgId: org }, projectId)).map((each) => each.name)

    scenario('keeps a value for one project and one connection, and lists it without its value', async () => {
        const token = sealed('TOKEN')
        const key = sealed('API_KEY')

        expect(await write(sealed('ZED'), { connectionId: cdn })).toBe('written')
        expect(await write(token)).toBe('written')
        expect(await write(key)).toBe('written')

        const listed = await store.listProjectSecrets({ orgId: org }, shop)

        // By connection name, then by name.
        expect(listed.map((each) => [each.connectionId, each.name])).toEqual([
            [api, 'API_KEY'],
            [api, 'TOKEN'],
            [cdn, 'ZED']
        ])
        expect(listed[1]).toEqual({
            connectionId: api,
            id: token.id,
            name: 'TOKEN',
            version: 1,
            fingerprint: token.fingerprint,
            updatedAt: clock.now(),
            updatedBy: user
        })
        expect(await read('TOKEN')).toEqual({ connectionRowVersion: 1, secret: token })
        expect(await read('TOKEN', docs)).toEqual({ connectionRowVersion: 1, secret: null })
        expect(await read('TOKEN', shop, cdn)).toEqual({ connectionRowVersion: 1, secret: null })
        expect(await names(docs)).toEqual([])
        // Neither a secret of the connection nor shown with it, but its key is one the server needs.
        expect(await store.readConnectionSecret({ orgId: org }, api, 'TOKEN')).toBeUndefined()
        expect((await store.getConnection({ orgId: org }, api))?.secrets).toEqual([])
        expect(await store.secretKekIds()).toContain(token.kekId)
    })

    scenario('reads and writes nothing unless project and connection are of the organization', async () => {
        const other = ids.next()
        const theirs = await project(other)
        const theirConnection = await connection('theirs', other)

        await write(sealed('TOKEN'))

        for (const [orgId, projectId, connectionId] of [
            [other, shop, api],
            [org, theirs, api],
            [org, shop, theirConnection],
            [other, theirs, api],
            [org, ids.next(), api],
            [org, shop, ids.next()],
            [org, 'not-a-uuid', api],
            [org, shop, '%'],
            ['not-a-uuid', shop, api]
        ] as const) {
            const place = { projectId, connectionId }

            expect(await store.writeProjectSecret({ orgId }, writing(sealed('NEW'), place))).toBe('not_found')
            expect(await read('TOKEN', projectId, connectionId, orgId)).toBeUndefined()
        }

        expect(await store.listProjectSecrets({ orgId: other }, shop)).toEqual([])
        expect(await store.listProjectSecrets({ orgId: org }, theirs)).toEqual([])
        expect(await store.listProjectSecrets({ orgId: org }, 'not-a-uuid')).toEqual([])
        expect(await names()).toEqual(['TOKEN'])
    })

    scenario('reaches the same value by ids in capitals', async () => {
        const token = sealed('TOKEN')
        const up = { projectId: shop.toUpperCase(), connectionId: api.toUpperCase() }

        expect(await store.writeProjectSecret({ orgId: org.toUpperCase() }, writing(token, up))).toBe(
            'written'
        )
        expect((await read('TOKEN'))?.secret).toEqual(token)
        expect((await read('TOKEN', up.projectId, up.connectionId))?.secret).toEqual(token)
        expect(await names(up.projectId)).toEqual(['TOKEN'])
        expect(projectSecretScope(up.projectId, up.connectionId)).toBe(projectSecretScope(shop, api))
    })

    scenario('writes over the version it was read at, once, by the same row', async () => {
        const first = sealed('TOKEN')

        // Two people writing a new name at once: one of them is told.
        const both = await Promise.all([write(first), write(sealed('TOKEN'))])

        expect([...both].sort()).toEqual(['stale', 'written'])

        const held = (await read('TOKEN'))?.secret as SealedSecretRow
        const second = sealed('TOKEN', 2, held.id)

        expect(await write(second)).toBe('written')
        expect(await write(sealed('TOKEN', 2, held.id))).toBe('stale')
        expect(await write(sealed('TOKEN', 3, ids.next()))).toBe('stale')
        expect(await write(sealed('OTHER', 3, held.id))).toBe('stale')
        expect(await write(sealed('TOKEN', 3, held.id), { projectId: docs })).toBe('stale')
        expect((await read('TOKEN'))?.secret).toEqual(second)
        expect(await names(docs)).toEqual([])
    })

    scenario('writes nothing for a connection changed since it was seen', async () => {
        const token = sealed('TOKEN')

        await write(token)
        await store.updateConnection(
            { orgId: org },
            { id: api, expectedRowVersion: 1, name: 'renamed', by: user, now: clock.now() }
        )

        expect(await write(sealed('NEW'))).toBe('stale')
        expect(await write(sealed('TOKEN', 2, token.id))).toBe('stale')
        expect(await read('TOKEN')).toEqual({ connectionRowVersion: 2, secret: token })
        expect(await write(sealed('NEW'), { connectionRowVersion: 2 })).toBe('written')
    })

    scenario(`keeps at most ${MAX_PROJECT_SECRETS} values for a project and a connection`, async () => {
        const first = sealed('N0')

        await write(first)

        for (let index = 1; index < MAX_PROJECT_SECRETS - 1; index++) {
            await write(sealed(`N${index}`))
        }

        // One place left, asked for twice at once.
        const last = await Promise.all([write(sealed('LAST_A')), write(sealed('LAST_B'))])

        expect([...last].sort()).toEqual(['full', 'written'])
        expect(await write(sealed('ONE_MORE'))).toBe('full')
        // A name already kept is stale, not full, and can still be replaced.
        expect(await write(sealed('N0'))).toBe('stale')
        expect(await write(sealed('N0', 2, first.id))).toBe('written')
        expect(await write(sealed('ONE_MORE'), { projectId: docs })).toBe('written')
        expect(await write(sealed('ONE_MORE'), { connectionId: cdn })).toBe('written')
        expect((await names()).length).toBe(MAX_PROJECT_SECRETS + 1)
    })

    scenario('deletes a value only at the version read, in its own project and connection', async () => {
        const token = sealed('TOKEN')
        const at = { projectId: shop, connectionId: api, id: token.id, version: 1 }

        await write(token)
        await write(sealed('TOKEN', 2, token.id))

        const remove = (over = {}, orgId = org) => store.deleteProjectSecret({ orgId }, { ...at, ...over })

        expect(await remove()).toBe('stale')
        expect(await remove({ version: 2, projectId: docs })).toBe('not_found')
        expect(await remove({ version: 2, connectionId: cdn })).toBe('not_found')
        expect(await remove({ version: 2 }, ids.next())).toBe('not_found')
        expect(await remove({ version: 2, id: 'not-a-uuid' })).toBe('not_found')
        expect(await names()).toEqual(['TOKEN'])
        expect(await remove({ version: 2, id: token.id.toUpperCase() })).toBe('deleted')
        expect(await remove({ version: 2 })).toBe('not_found')
        expect(await names()).toEqual([])
    })
})
