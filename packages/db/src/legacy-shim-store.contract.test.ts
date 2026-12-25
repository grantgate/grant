// SPDX-License-Identifier: Apache-2.0
// What the older release route reads and writes, on every dialect: the organization by its slug, the
// mapping in `instance_setting` and the organization's own secrets.

import { type SQL, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { SealedSecretRow } from './connection-store.ts'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import type { PgDb } from './pg-store.ts'
import type { SqliteDb } from './sqlite-store.ts'
import type { Store } from './store.ts'

describe.each(harnesses)('LegacyShimStore on %s', (_name, make) => {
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

    const run = async (statement: SQL) => {
        const { db, provider } = store.authDatabase

        if (provider === 'pg') {
            await (db as PgDb).execute(statement)
        } else {
            await (db as SqliteDb).run(statement)
        }
    }

    const organization = (id: string, slug: string) =>
        run(sql`INSERT INTO auth_organization (id, name, slug, created_at)
            VALUES (${id}, 'Acme', ${slug}, ${clock.now().toISOString()})`)

    const sealed = (version = 1, id = ids.next(), name = 'LEGACY_SHARED_SECRET'): SealedSecretRow => ({
        id,
        name,
        version,
        ciphertext: `v1.nonce.value-${version}`,
        wrappedDek: `v1.nonce.dek-${version}`,
        kekId: 'a1b2c3d4e5f60718',
        fingerprint: `0000000${version}`
    })

    const read = (scope: string) => store.readOrgSecret({ orgId: scope }, 'LEGACY_SHARED_SECRET')

    const write = (item: SealedSecretRow, scope = org) =>
        store.writeOrgSecret({ orgId: scope }, item, user, clock.now())

    scenario('finds an organization by its slug, and only by that', async () => {
        const slug = `acme-${org}`
        await organization(org, slug)

        await expect(store.findOrganizationBySlug(slug)).resolves.toBe(org)

        for (const other of ['acme', `${slug}x`, slug.toUpperCase(), '', '%']) {
            await expect(store.findOrganizationBySlug(other)).resolves.toBeUndefined()
        }
    })

    scenario('keeps the mapping of one organization apart from another’s', async () => {
        const other = ids.next()
        const first = { repositories: { 'acme/web': { project: 'web', artifactField: { web: 'image' } } } }
        const second = { repositories: {} }

        await expect(store.getLegacyShimSetting({ orgId: org })).resolves.toBeUndefined()

        await store.saveLegacyShimSetting({ orgId: org }, first, clock.now())

        await expect(store.getLegacyShimSetting({ orgId: org })).resolves.toEqual(first)
        await expect(store.getLegacyShimSetting({ orgId: org.toUpperCase() })).resolves.toEqual(first)
        await expect(store.getLegacyShimSetting({ orgId: other })).resolves.toBeUndefined()

        // Saved again, it is replaced whole.
        await store.saveLegacyShimSetting({ orgId: org.toUpperCase() }, second, clock.now())

        await expect(store.getLegacyShimSetting({ orgId: org })).resolves.toEqual(second)
    })

    scenario('replaces the mapping only while it is what was read', async () => {
        const scope = { orgId: org }
        // Keys out of order: what is compared is the value, however a database keeps it.
        const one = { repositories: { 'acme/z': { project: 'z', artifactField: { z: 'b', a: 'c' } } } }
        const two = { repositories: {} }
        const save = (setting: Record<string, unknown>, read: unknown) =>
            store.saveLegacyShimSetting(scope, setting, clock.now(), { read })

        // Nothing was read: written only while there is nothing.
        await expect(save(one, undefined)).resolves.toBe(true)
        await expect(save(two, undefined)).resolves.toBe(false)
        const read = await store.getLegacyShimSetting(scope)
        await expect(read).toEqual(one)

        await expect(save(two, read)).resolves.toBe(true)
        // What was read has moved on.
        await expect(save(one, read)).resolves.toBe(false)
        await expect(store.getLegacyShimSetting(scope)).resolves.toEqual(two)

        // Two at once over the same reading: one is written.
        const both = await Promise.all([save(one, two), save(one, two)])
        expect(both.sort()).toEqual([false, true])
    })

    scenario('writes a secret of the organization one version at a time', async () => {
        const id = ids.next()

        await expect(read(org)).resolves.toBeUndefined()
        await expect(write(sealed(2, id))).resolves.toBe(false)
        await expect(write(sealed(1, id))).resolves.toBe(true)
        await expect(read(org)).resolves.toEqual({ ...sealed(1, id), updatedAt: clock.now() })

        // Nothing but the next version of the same row replaces it.
        await expect(write(sealed(1))).resolves.toBe(false)
        await expect(write(sealed(1, id))).resolves.toBe(false)
        await expect(write(sealed(2))).resolves.toBe(false)
        await expect(write(sealed(3, id))).resolves.toBe(false)
        await expect(read(org)).resolves.toMatchObject({ version: 1, ciphertext: 'v1.nonce.value-1' })

        clock.advance(1000)
        await expect(write(sealed(2, id))).resolves.toBe(true)
        await expect(read(org)).resolves.toEqual({ ...sealed(2, id), updatedAt: clock.now() })
        await expect(store.secretKekIds()).resolves.toContain('a1b2c3d4e5f60718')
    })

    scenario('lets one of two writers of the same version win', async () => {
        const id = ids.next()
        const first = await Promise.all([write(sealed(1)), write(sealed(1))])

        expect(first.sort()).toEqual([false, true])

        const other = ids.next()
        await write(sealed(1, id), other)
        const second = await Promise.all([write(sealed(2, id), other), write(sealed(2, id), other)])

        expect(second.sort()).toEqual([false, true])
    })

    scenario('reads no secret of another organization, scope or name', async () => {
        const other = ids.next()
        await write(sealed(), other)
        await store.createConnection({
            id: ids.next(),
            orgId: org,
            kind: 'github',
            name: 'GitHub',
            config: {},
            connectorVersion: '0.1.0',
            createdBy: user,
            now: clock.now(),
            secrets: [sealed()]
        })

        await expect(read(org)).resolves.toBeUndefined()

        await write(sealed(1, ids.next(), 'ANOTHER_SECRET'))

        await expect(read(org)).resolves.toBeUndefined()
        await expect(store.readOrgSecret({ orgId: org }, 'ANOTHER_SECRET')).resolves.toMatchObject({
            name: 'ANOTHER_SECRET'
        })
    })

    scenario('finds nothing for an id that is none', async () => {
        const scope = { orgId: 'not-an-id' }

        await expect(store.readOrgSecret(scope, 'LEGACY_SHARED_SECRET')).resolves.toBeUndefined()
        await expect(store.writeOrgSecret(scope, sealed(), user, clock.now())).resolves.toBe(false)
        await expect(store.getLegacyShimSetting(scope)).resolves.toBeUndefined()
    })
})
