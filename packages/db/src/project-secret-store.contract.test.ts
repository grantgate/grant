// SPDX-License-Identifier: Apache-2.0
// ProjectSecretStore contract: the same scenarios on SQLite, D1 and Postgres. Values here
// stand in for sealed secrets; the store never opens them.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ConnectionUpdate, SealedSecretRow } from './connection-store.ts'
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

    const update = (id: string, over: Partial<ConnectionUpdate> = {}) =>
        ({
            id,
            expectedRowVersion: 1,
            config: { baseUrl: 'https://elsewhere.example.com' },
            movesAddress: false,
            by: user,
            now: clock.now(),
            ...over
        }) as ConnectionUpdate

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
        expect(await store.readConnectionSecret({ orgId: org }, api, 'TOKEN')).toEqual({
            connectionRowVersion: 1,
            secret: null
        })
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

    scenario('changes nothing of an archived project, which is still read', async () => {
        const token = sealed('TOKEN')

        await write(token)
        await store.setProjectArchived(org, shop, true, clock.now())

        expect(await write(sealed('NEW'))).toBe('archived')
        expect(await write(sealed('TOKEN', 2, token.id))).toBe('archived')
        expect(
            await store.deleteProjectSecret(
                { orgId: org },
                { projectId: shop, connectionId: api, name: 'TOKEN', id: token.id, version: 1 }
            )
        ).toBe('archived')
        expect((await read('TOKEN'))?.secret).toEqual(token)
        expect(await names()).toEqual(['TOKEN'])
        expect(await write(sealed('NEW'), { projectId: docs })).toBe('written')

        await store.setProjectArchived(org, shop, false, clock.now())
        expect(await write(sealed('NEW'))).toBe('written')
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
        await store.updateConnection({ orgId: org }, update(api, { config: undefined, name: 'renamed' }))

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
        const at = { projectId: shop, connectionId: api, name: 'TOKEN', id: token.id, version: 1 }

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

    scenario('deletes no value of another name than the one told', async () => {
        const kept = sealed('PROD_TOKEN')

        await write(kept)
        await write(sealed('UNREAD'))

        for (const name of ['UNREAD', 'NEVER_KEPT']) {
            expect(
                await store.deleteProjectSecret(
                    { orgId: org },
                    { projectId: shop, connectionId: api, name, id: kept.id, version: 1 }
                )
            ).toBe('not_found')
        }

        expect((await names()).sort()).toEqual(['PROD_TOKEN', 'UNREAD'])
    })

    /** One value in each project for `api`, and one for `cdn`, which stays whatever becomes of `api`. */
    async function kept() {
        const values = [sealed('TOKEN'), sealed('OTHER'), sealed('KEPT')] as const

        await write(values[0])
        await write(values[1], { projectId: docs })
        await write(values[2], { connectionId: cdn })

        return [
            {
                id: values[0].id,
                projectId: shop,
                name: 'TOKEN',
                version: 1,
                fingerprint: values[0].fingerprint
            },
            {
                id: values[1].id,
                projectId: docs,
                name: 'OTHER',
                version: 1,
                fingerprint: values[1].fingerprint
            }
        ]
    }

    const byName = (values: { name: string }[]) => [...values].sort((a, b) => a.name.localeCompare(b.name))

    scenario(
        'moves an address with values only when confirmed, and takes them in the same write',
        async () => {
            const values = await kept()
            const asked = await store.updateConnection(
                { orgId: org },
                update(api, { movesAddress: { confirmed: 0 } })
            )

            expect(asked.status).toBe('unconfirmed')
            expect(byName(asked.projectSecrets)).toEqual(byName(values))
            expect(await store.getConnection({ orgId: org }, api)).toMatchObject({
                config: { baseUrl: 'https://api.example.com' },
                rowVersion: 1
            })
            expect(await names()).toEqual(['TOKEN', 'KEPT'])

            // Told of another number than there is now: refused again, with what there is.
            for (const confirmed of [1, 3]) {
                const again = await store.updateConnection(
                    { orgId: org },
                    update(api, { movesAddress: { confirmed } })
                )

                expect([again.status, again.projectSecrets.length]).toEqual(['unconfirmed', 2])
            }

            const moved = await store.updateConnection(
                { orgId: org },
                update(api.toUpperCase(), { movesAddress: { confirmed: 2 } })
            )

            expect(moved.status).toBe('updated')
            expect(byName(moved.projectSecrets)).toEqual(byName(values))
            expect(await read('TOKEN')).toEqual({ connectionRowVersion: 2, secret: null })
            expect(await read('OTHER', docs)).toEqual({ connectionRowVersion: 2, secret: null })
            expect(await names()).toEqual(['KEPT'])

            // Nothing left to lose: no confirmation is asked for.
            expect(
                await store.updateConnection(
                    { orgId: org },
                    update(api, { expectedRowVersion: 2, movesAddress: { confirmed: 0 } })
                )
            ).toEqual({ status: 'updated', projectSecrets: [] })
        }
    )

    scenario('removes no value with a move that is stale, or with a change that moves nothing', async () => {
        await kept()

        for (const confirmed of [0, 2]) {
            expect(
                await store.updateConnection(
                    { orgId: org },
                    update(api, { expectedRowVersion: 9, movesAddress: { confirmed } })
                )
            ).toEqual({ status: 'stale', projectSecrets: [] })
        }

        expect(
            await store.updateConnection(
                { orgId: ids.next() },
                update(api, { movesAddress: { confirmed: 2 } })
            )
        ).toEqual({ status: 'not_found', projectSecrets: [] })
        expect(await store.updateConnection({ orgId: org }, update(api))).toEqual({
            status: 'updated',
            projectSecrets: []
        })
        expect(await names()).toEqual(['TOKEN', 'KEPT'])
        expect(await names(docs)).toEqual(['OTHER'])
    })

    scenario('keeps the values when the move itself is not written', async () => {
        await kept()

        // The new name is taken, so the whole change is undone, the removal with it.
        const clash = update(api, { name: 'cdn', movesAddress: { confirmed: 2 } })

        await expect(store.updateConnection({ orgId: org }, clash)).rejects.toThrow()
        expect(await names()).toEqual(['TOKEN', 'KEPT'])
        expect((await read('TOKEN'))?.connectionRowVersion).toBe(1)
    })

    scenario('removes no value unasked when a write races the move', async () => {
        const [written, moved] = await Promise.all([
            write(sealed('RACE')),
            store.updateConnection({ orgId: org }, update(api, { movesAddress: { confirmed: 0 } }))
        ])

        // The write first, and the move is told of it; or the move first, and the write is told it moved.
        expect([
            ['written', 'unconfirmed'],
            ['stale', 'updated']
        ]).toContainEqual([written, moved.status])
    })

    scenario('deletes a connection with what projects keep for it', async () => {
        const values = await kept()

        for (const [orgId, id] of [
            [ids.next(), api],
            [org, '%'],
            [org, ids.next()]
        ] as const) {
            expect(await store.deleteConnection({ orgId }, id)).toEqual({
                status: 'not_found',
                projectSecrets: []
            })
        }

        expect(await names()).toEqual(['TOKEN', 'KEPT'])

        const deleted = await store.deleteConnection({ orgId: org }, api.toUpperCase())

        expect(deleted.status).toBe('deleted')
        expect(byName(deleted.projectSecrets)).toEqual(byName(values))
        expect(await read('TOKEN')).toBeUndefined()
        expect(await names()).toEqual(['KEPT'])
        expect(await names(docs)).toEqual([])
    })
})
