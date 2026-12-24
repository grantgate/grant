// SPDX-License-Identifier: Apache-2.0
// SetupRepository contract (.plan/10 §11.5, 12 D-12.24): the same scenarios on SQLite, D1 and Postgres.
// Setup happens once per instance, so every scenario gets a database of its own.

import { MAX_SETUP_TOKENS, type SetupTokenRecord } from '@grantgate/core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import { lockWaits } from './pg-lock.fixtures.ts'
import { createPgSetupStore } from './pg-setup-store.ts'
import type { PgDb } from './pg-store.ts'
import { instanceSetting } from './schema/pg.ts'
import type { Store } from './store.ts'

const HOUR = 60 * 60 * 1000

describe.each(harnesses)('SetupRepository on %s', (dialect, make) => {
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

    const finish = (store: Pick<Store, 'completeSetup'>, userId: string, tokenHash: string, slug = 'acme') =>
        store.completeSetup({
            tokenHash,
            now: clock.now(),
            userId,
            organization: { id: ids.next(), name: 'Acme', slug },
            memberId: ids.next()
        })

    describe.runIf(dialect === 'postgres')('under a repeatable read default', () => {
        let harness: Harness
        let store: Store

        beforeEach(async () => {
            harness = make()
            store = await harness.open()
        })
        afterEach(async () => {
            await store.close()
            await harness.dispose()
        })
        // Registered after the close above, so it releases its connections first (hooks stack).
        const locks = lockWaits(() => (store.authDatabase.db as PgDb).$client)

        /** Starts `write` while another connection holds the setup lock, then completes setup there. */
        async function completedDuringWait<T>(
            write: (setup: ReturnType<typeof createPgSetupStore>) => Promise<T>
        ) {
            const holder = await locks.connect()
            const writer = await locks.connect('repeatable read')
            await holder.client.query('BEGIN')
            await holder.client.query(
                "SELECT pg_advisory_xact_lock(hashtextextended('instance_setting:setup', 0))"
            )
            const writing = locks.start(write(createPgSetupStore(writer.db)))
            await locks.waitsFor(writer.pid, holder.pid)
            await holder.client.query(
                "INSERT INTO instance_setting (key, value, updated_at) VALUES ('setup_completed', '{}', $1)",
                [clock.now()]
            )
            await holder.client.query('COMMIT')
            return writing
        }

        it('saves no token once setup completed while it waited', async () => {
            expect(await completedDuringWait((setup) => setup.saveSetupToken(token('late')))).toBe(false)
            // Not through `select`: authDatabase.schema holds only the auth_* tables on PostgreSQL.
            const db = store.authDatabase.db as PgDb
            const rows = await db.select({ key: instanceSetting.key }).from(instanceSetting)
            expect(rows).toEqual([{ key: 'setup_completed' }])
        })

        it('refuses a token when setup completed while it waited', async () => {
            const owner = await user(store)
            await store.saveSetupToken(token('hash-1'))
            expect(await completedDuringWait((setup) => finish(setup, owner, 'hash-1'))).toBe('invalid_token')
            expect(await select(store, 'auth_organization')).toEqual([])
        })
    })

    scenario('keeps the token of each start, newest first, one row per hash', async (store) => {
        expect(await store.getSetupState()).toEqual({ completed: false, tokens: [] })
        expect(await store.saveSetupToken(token('first'))).toBe(true)
        clock.advance(1000)
        expect(await store.saveSetupToken(token('second', 12))).toBe(true)
        // Replicas started with the same GRANT_SETUP_TOKEN store one row.
        clock.advance(1000)
        expect(await store.saveSetupToken(token('second', 12))).toBe(true)

        const state = await store.getSetupState()

        expect(state).toEqual({ completed: false, tokens: [token('second', 12), expect.anything()] })
        expect(state.completed === false && state.tokens[1]?.hash).toBe('first')
    })

    scenario('drops expired tokens, and the oldest beyond the limit', async (store) => {
        await store.saveSetupToken(token('short', 1))

        for (let index = 0; index < MAX_SETUP_TOKENS + 2; index += 1) {
            clock.advance(HOUR / 10)
            await store.saveSetupToken(token(`hash-${index}`))
        }

        const state = await store.getSetupState()
        const hashes = state.completed ? [] : state.tokens.map((stored) => stored.hash)

        expect(hashes).toHaveLength(MAX_SETUP_TOKENS)
        expect(hashes[0]).toBe(`hash-${MAX_SETUP_TOKENS + 1}`)
        expect(hashes).not.toContain('short')
        expect(hashes).not.toContain('hash-0')
        expect(hashes).not.toContain('hash-1')
    })

    scenario('finishes with any token that has not expired, and removes them all', async (store) => {
        const owner = await user(store)

        await store.saveSetupToken(token('old'))
        clock.advance(1000)
        await store.saveSetupToken(token('new'))
        expect(await finish(store, owner, 'old')).toBe('completed')
        expect(await store.getSetupState()).toEqual({ completed: true })
        expect(await finish(store, owner, 'new', 'other')).toBe('invalid_token')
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
        expect(await store.getSetupState()).toMatchObject({ completed: false, tokens: [{ hash: 'hash-1' }] })
        // A wrong token is never blamed on the URL name, taken or not.
        expect(await finish(store, owner, 'wrong-hash', 'acme')).toBe('invalid_token')
        expect(await finish(store, owner, 'hash-1', 'acme-2')).toBe('completed')
        // Nor is a used one.
        expect(await finish(store, owner, 'hash-1', 'acme')).toBe('invalid_token')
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
