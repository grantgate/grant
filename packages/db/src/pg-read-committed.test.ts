// SPDX-License-Identifier: Apache-2.0
// The isolation level PostgreSQL writers ask for after a lock wait, checked without a server.

import { describe, expect, it } from 'vitest'
import { createPgCardMessageStore } from './pg-card-message-store.ts'
import { createPgConfigStore } from './pg-config-store.ts'
import { createPgConnectionStore } from './pg-connection-store.ts'
import { createPgProjectRoleStore } from './pg-project-role-store.ts'
import { createPgProjectSecretStore } from './pg-project-secret-store.ts'
import { createPgReleaseStore } from './pg-release-store.ts'
import { createPgSetupStore } from './pg-setup-store.ts'
import type { PgDb } from './pg-store.ts'

const id = '0193d1f2-7a00-7000-8000-0000000000c1'
const now = new Date('2026-12-07T00:00:00.000Z')
const nothing = { events: [], jobs: [] }

const writers: [string, (db: PgDb) => Promise<unknown>][] = [
    [
        'createRelease',
        (db) =>
            createPgReleaseStore(db).createRelease(
                { id, orgId: id, projectId: id, configRevisionId: id } as never,
                nothing
            )
    ],
    [
        'updateRelease',
        (db) =>
            createPgReleaseStore(db).updateRelease(
                { orgId: id },
                { id, expected: { rowVersion: 1 }, set: {}, now },
                nothing
            )
    ],
    ['setProjectArchived', (db) => createPgConfigStore(db).setProjectArchived(id, id, false, now)],
    ['redrawIfRestored', (db) => createPgCardMessageStore(db).redrawIfRestored({ orgId: id }, id, now, id)],
    [
        'setProjectRoles',
        (db) =>
            createPgProjectRoleStore(db).setProjectRoles(
                { orgId: id },
                { projectId: id, userId: 'alice', roles: [], ids: [], expiresAt: null, by: 'alice', now }
            )
    ],
    [
        'writeProjectSecret',
        (db) =>
            createPgProjectSecretStore(db).writeProjectSecret({ orgId: id }, {
                projectId: id,
                connectionId: id,
                secret: {}
            } as never)
    ],
    [
        'updateConnection',
        (db) =>
            createPgConnectionStore(db).updateConnection(
                { orgId: id },
                { id, expectedRowVersion: 1, by: id, now }
            )
    ],
    ['deleteConnection', (db) => createPgConnectionStore(db).deleteConnection({ orgId: id }, id)],
    [
        'saveSetupToken',
        (db) => createPgSetupStore(db).saveSetupToken({ hash: 'hash', createdAt: now, expiresAt: now })
    ],
    [
        'completeSetup',
        (db) =>
            createPgSetupStore(db).completeSetup({
                tokenHash: 'hash',
                now,
                userId: id,
                organization: { id, name: 'Acme', slug: 'acme' },
                memberId: id
            })
    ]
]

describe('PostgreSQL writers that wait for a lock', () => {
    it.each(writers)('%s runs at read committed', async (_name, write) => {
        const opened = new Error('the transaction was opened')
        let isolation: string | undefined
        const db = {
            transaction: async (_work: unknown, options?: { isolationLevel: string }) => {
                isolation = options?.isolationLevel
                throw opened
            }
        } as unknown as PgDb

        await expect(write(db)).rejects.toBe(opened)
        expect(isolation).toBe('read committed')
    })
})
