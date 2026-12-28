// SPDX-License-Identifier: Apache-2.0
// What the guard of member writes refuses: the shapes and the bulk writes it does not judge, so that a library
// update which starts to use one fails instead of writing past it.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSqlite, type Store } from '@grantgate/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { clock, ids } from '../../db/src/time.fixtures.ts'
import { keepingAnOwner } from './owner-guard.ts'

describe('the guard of member writes', () => {
    let dir: string
    let store: Store

    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), 'grant-guard-'))
        store = openSqlite(join(dir, 'grant.db'))
    })

    afterAll(async () => {
        await store.close()
        rmSync(dir, { recursive: true, force: true })
    })

    const adapter = () => {
        const refusal = { code: 'LAST_OWNER', message: 'No' }
        const options = {
            refusals: { remove: refusal, setRole: refusal },
            clock,
            ids,
            removed: () => {},
            roleChanged: () => {},
            rolesTaken: () => {}
        }

        return keepingAnOwner(store.authDatabase, options)({})
    }
    const byId = [{ field: 'id', value: 'one' }]

    it.each(['member', 'auth_member'])('refuses every bulk write to %s', async (model) => {
        const { updateMany, deleteMany, consumeOne, incrementOne } = adapter()
        const writes = [
            async () => updateMany({ model, where: byId, update: { role: 'owner' } }),
            async () => deleteMany({ model, where: byId }),
            async () => consumeOne({ model, where: byId }),
            async () => incrementOne({ model, where: byId, increment: {} })
        ]

        for (const write of writes) await expect(write()).rejects.toThrow('one at a time')
    })

    it.each<[string, Record<string, unknown>]>([
        ['a list of roles', { role: ['owner'] }],
        ['a role cleared', { role: null }],
        ['a role with something else', { role: 'member', userId: 'two' }],
        ['something that is no role', { userId: 'two' }],
        ['nothing', {}]
    ])('refuses an update that sets %s', async (_, update) => {
        await expect(adapter().update({ model: 'member', where: byId, update })).rejects.toThrow(
            'one at a time'
        )
    })

    it('refuses a member written by anything but their id, or made without their person', async () => {
        const byUser = [{ field: 'userId', value: 'two' }]

        await expect(adapter().delete({ model: 'member', where: byUser })).rejects.toThrow('one at a time')
        await expect(
            adapter().update({ model: 'member', where: byUser, update: { role: 'member' } })
        ).rejects.toThrow('one at a time')
        await expect(adapter().create({ model: 'member', data: { role: 'member' } })).rejects.toThrow(
            'one at a time'
        )
    })

    it.each<[string, Record<string, unknown>]>([
        ['a key it does not know', { teamId: 'one' }],
        ['an id nobody asked it to keep', { id: 'one' }],
        ['a time that is no time', { createdAt: '2026-12-07' }]
    ])('refuses to make a member with %s', async (_, more) => {
        const data = { organizationId: 'one', userId: 'two', role: 'member', ...more }

        await expect(adapter().create({ model: 'member', data })).rejects.toThrow('one at a time')
    })
})
