// SPDX-License-Identifier: Apache-2.0
// How PostgreSQL's writers hold a connection's row, and what a confirmed move reports, checked against a stub
// client, for runs without a server.

import { getTableName, type Table } from 'drizzle-orm'
import { QueryBuilder } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'
import { createPgConnectionStore } from './pg-connection-store.ts'
import { createPgProjectSecretStore } from './pg-project-secret-store.ts'
import type { PgDb } from './pg-store.ts'
import { projectSecretScope } from './project-secret-store.ts'

const id = '0193d1f2-7a00-7000-8000-0000000000c1'
const now = new Date('2026-12-07T00:00:00.000Z')
const change = { id, expectedRowVersion: 1, by: 'alice', now }

/** A database whose transactions run on `tx`; a query built outside one is only ever a condition. */
const database = (tx: object) =>
    ({
        select: (fields: never) => new QueryBuilder().select(fields),
        transaction: async (work: (handle: unknown) => unknown) => work(tx)
    }) as unknown as PgDb

const writers: [string, (db: PgDb) => Promise<unknown>][] = [
    ['updateConnection', (db) => createPgConnectionStore(db).updateConnection({ orgId: id }, change)],
    [
        'writeProjectSecret',
        (db) =>
            createPgProjectSecretStore(db).writeProjectSecret({ orgId: id }, {
                projectId: id,
                connectionId: id,
                secret: {}
            } as never)
    ]
]

describe("PostgreSQL writers of a connection's row and of what is kept for it", () => {
    it.each(writers)('%s first takes the row for no key update', async (_name, write) => {
        const stopped = new Error('the first lock was asked for')
        const taken: string[] = []
        const tx = {
            select: () => ({
                from: (table: Table) => ({
                    where: () => ({
                        for: async (strength: string) => {
                            taken.push(`${getTableName(table)} for ${strength}`)
                            throw stopped
                        }
                    })
                })
            })
        }

        await expect(write(database(tx))).rejects.toBe(stopped)
        expect(taken).toEqual(['connection for no key update'])
    })

    it("writeProjectSecret then holds the project's row for share, so it is not archived meanwhile", async () => {
        const stopped = new Error('the second lock was asked for')
        const taken: string[] = []
        const tx = {
            select: () => ({
                from: (table: Table) => ({
                    where: () => ({
                        for: async (strength: string) => {
                            taken.push(`${getTableName(table)} for ${strength}`)
                            if (taken.length > 1) throw stopped

                            return [{ rowVersion: 1 }]
                        }
                    })
                })
            })
        }

        await expect(writers[1]?.[1](database(tx))).rejects.toBe(stopped)
        expect(taken).toEqual(['connection for no key update', 'project for share'])
    })

    it('tells of the values a confirmed move deleted, not of those it read before', async () => {
        const value = (name: string) => ({
            scope: projectSecretScope(id, id),
            id: name,
            name,
            version: 1,
            fingerprint: '00000000'
        })
        const tx = {
            select: () => ({
                from: (table: Table) => ({
                    where: () =>
                        getTableName(table) === 'connection'
                            ? { for: async () => [{ id }] }
                            : Promise.resolve([value('GONE_MEANWHILE'), value('REMOVED')])
                })
            }),
            delete: () => ({ where: () => ({ returning: async () => [value('REMOVED')] }) }),
            update: () => ({ set: () => ({ where: async () => [] }) })
        }
        const moved = await createPgConnectionStore(database(tx)).updateConnection(
            { orgId: id },
            { ...change, config: {}, movesAddress: { confirmed: 2 } }
        )

        expect(moved.status).toBe('updated')
        expect(moved.projectSecrets.map((removed) => removed.name)).toEqual(['REMOVED'])
    })

    it('changes and removes nothing where the values are not as many as were confirmed', async () => {
        const kept = ['FIRST', 'SINCE'].map((name) => ({ scope: projectSecretScope(id, id), id: name, name }))
        // It can neither delete nor update: the answer is given before either is tried.
        const tx = {
            select: () => ({
                from: (table: Table) => ({
                    where: () =>
                        getTableName(table) === 'connection'
                            ? { for: async () => [{ id }] }
                            : Promise.resolve(kept)
                })
            })
        }
        const moved = await createPgConnectionStore(database(tx)).updateConnection(
            { orgId: id },
            { ...change, config: {}, movesAddress: { confirmed: 1 } }
        )

        expect(moved.status).toBe('unconfirmed')
        expect(moved.projectSecrets.map((value) => value.name)).toEqual(['FIRST', 'SINCE'])
    })
})
