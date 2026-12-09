// SPDX-License-Identifier: Apache-2.0
// SetupRepository contract (.plan/10 §11.5, 12 D-12.24): the same scenarios on SQLite, D1 and Postgres.
// Setup happens once per instance, so every scenario gets a database of its own.

import type { SetupTokenRecord } from '@grantgate/core'
import { describe, expect, it } from 'vitest'
import { clock, harnesses, ids } from './harness.fixtures.ts'
import type { Store } from './store.ts'

const HOUR = 60 * 60 * 1000

describe.each(harnesses)('SetupRepository on %s', (_name, make) => {
    const scenario = (title: string, body: (store: Store) => Promise<void>) =>
        it(title, async () => {
            const harness = make()
            const store = await harness.open()

            try {
                await body(store)
            } finally {
                await store.close()
                await harness.dispose()
            }
        })

    // biome-ignore lint/suspicious/noExplicitAny: the auth tables are typed per dialect.
    const authDb = (store: Store) => store.authDatabase.db as any
    const table = (store: Store, name: string) => store.authDatabase.schema[name] as never

    async function user(store: Store) {
        const id = ids.next()

        await authDb(store)
            .insert(table(store, 'auth_user'))
            .values({
                id,
                name: 'Owner',
                email: `${id}@acme.test`,
                emailVerified: true,
                createdAt: clock.now(),
                updatedAt: clock.now()
            })
        return id
    }

    const select = (store: Store, name: string) => authDb(store).select().from(table(store, name))

    const token = (hash: string, hours = 24): SetupTokenRecord => ({
        hash,
        createdAt: clock.now(),
        expiresAt: new Date(clock.now().getTime() + hours * HOUR)
    })

    const finish = (store: Store, userId: string, tokenHash: string, slug = 'acme') =>
        store.completeSetup({
            tokenHash,
            now: clock.now(),
            userId,
            organization: { id: ids.next(), name: 'Acme', slug },
            memberId: ids.next()
        })

    scenario('starts with no token, then keeps only the latest one', async (store) => {
        expect(await store.getSetupState()).toEqual({ completed: false, token: null })
        expect(await store.saveSetupToken(token('first'))).toBe(true)
        expect(await store.saveSetupToken(token('second', 12))).toBe(true)
        expect(await store.getSetupState()).toEqual({ completed: false, token: token('second', 12) })
    })

    scenario('makes the user owner and instance admin, and uses the token up', async (store) => {
        const owner = await user(store)
        const other = await user(store)

        await store.saveSetupToken(token('hash-1'))
        expect(await finish(store, owner, 'hash-1', 'acme-platform')).toBe('completed')

        const [organization] = await select(store, 'auth_organization')
        const members = await select(store, 'auth_member')
        const users = await select(store, 'auth_user')

        expect(organization).toMatchObject({ name: 'Acme', slug: 'acme-platform' })
        expect(members).toEqual([
            expect.objectContaining({ organizationId: organization.id, userId: owner, role: 'owner' })
        ])
        expect(users.find((row: { id: string }) => row.id === owner)).toMatchObject({ isInstanceAdmin: true })
        expect(users.find((row: { id: string }) => row.id === other)).toMatchObject({
            isInstanceAdmin: false
        })
        expect(await store.getSetupState()).toEqual({ completed: true })

        // The token is gone, and nothing can set it up again.
        expect(await finish(store, other, 'hash-1', 'other')).toBe('invalid_token')
        expect(await store.saveSetupToken(token('hash-2'))).toBe(false)
        expect(await finish(store, other, 'hash-2', 'other')).toBe('invalid_token')
        expect(await select(store, 'auth_organization')).toHaveLength(1)
    })

    scenario('refuses a wrong hash, no token, and an expired token, writing nothing', async (store) => {
        const owner = await user(store)

        expect(await finish(store, owner, 'hash-1')).toBe('invalid_token')
        await store.saveSetupToken(token('hash-1', 1))
        expect(await finish(store, owner, 'other-hash')).toBe('invalid_token')
        clock.advance(HOUR)
        expect(await finish(store, owner, 'hash-1')).toBe('invalid_token')
        expect(await select(store, 'auth_organization')).toEqual([])
        expect(await store.getSetupState()).toMatchObject({ completed: false })
    })

    scenario('says when the URL name is taken, and keeps the token for another try', async (store) => {
        const owner = await user(store)

        await authDb(store)
            .insert(table(store, 'auth_organization'))
            .values({ id: ids.next(), name: 'Taken', slug: 'acme', createdAt: clock.now() })
        await store.saveSetupToken(token('hash-1'))
        expect(await finish(store, owner, 'hash-1', 'acme')).toBe('slug_taken')
        expect(await store.getSetupState()).toMatchObject({ completed: false, token: { hash: 'hash-1' } })
        expect(await finish(store, owner, 'hash-1', 'acme-2')).toBe('completed')
    })

    scenario('lets one of two setups with the same token win', async (store) => {
        const first = await user(store)
        const second = await user(store)

        await store.saveSetupToken(token('hash-1'))
        const results = await Promise.all([
            finish(store, first, 'hash-1', 'one'),
            finish(store, second, 'hash-1', 'two')
        ])

        expect(results.sort()).toEqual(['completed', 'invalid_token'])
        expect(await select(store, 'auth_organization')).toHaveLength(1)
        expect(
            (await select(store, 'auth_user')).filter(
                (row: { isInstanceAdmin: boolean }) => row.isInstanceAdmin
            )
        ).toHaveLength(1)
    })
})
