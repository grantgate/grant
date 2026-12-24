// SPDX-License-Identifier: Apache-2.0
// The order of PostgreSQL's transition() against a stub database, for runs without a server.

import type { RunStatus } from '@grantgate/config-model'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'
import { createPgStore, type PgDb } from './pg-store.ts'

const id = '0193d1f2-7a00-7000-8000-0000000000c1'
const projectId = '0193d1f2-7a00-7000-8000-0000000000c2'

/** Records what transition() asks of the database, in order. The first read finds `found`. */
async function transition(from: RunStatus[], to: RunStatus, found = [{ projectId }]) {
    const dialect = new PgDialect()
    const steps: string[] = []
    let condition = { sql: '', params: [] as unknown[] }
    let isolation: string | undefined
    const tx = {
        select: () => ({
            from: () => ({
                where: async () => {
                    steps.push('read')
                    return found
                }
            })
        }),
        execute: async (query: SQL) => {
            const { sql, params } = dialect.sqlToQuery(query)
            const lock = sql.includes('pg_advisory_xact_lock(') && params.includes(projectId)
            steps.push(lock ? 'lock' : 'other')
            return { rows: [] }
        },
        update: () => ({
            set: () => ({
                where: (where: SQL) => {
                    condition = dialect.sqlToQuery(where)
                    return {
                        returning: async () => {
                            steps.push('update')
                            return [{ id }]
                        }
                    }
                }
            })
        })
    }
    const db = {
        transaction: async (work: (handle: unknown) => unknown, options?: { isolationLevel: string }) => {
            isolation = options?.isolationLevel
            return work(tx)
        }
    } as unknown as PgDb
    const won = await createPgStore(db).transition({ id, from, to, now: new Date(0) })
    const sameProject = condition.sql.includes('"project_id"') && condition.params.includes(projectId)
    return { won, steps, isolation, sameProject }
}

describe('PostgreSQL transition and the project run lock', () => {
    it.each<{ from: RunStatus[] }>([
        { from: ['queued'] },
        { from: ['timed_out'] },
        { from: ['succeeded', 'running'] }
    ])('locks the project before a new success from $from', async ({ from }) => {
        expect(await transition(from, 'succeeded')).toEqual({
            won: true,
            steps: ['read', 'lock', 'update'],
            isolation: 'read committed',
            sameProject: true
        })
    })

    it('takes no lock when no run matches', async () => {
        expect(await transition(['queued'], 'succeeded', [])).toMatchObject({ won: false, steps: ['read'] })
    })

    it.each<[RunStatus, RunStatus]>([
        ['succeeded', 'succeeded'],
        ['queued', 'running'],
        ['queued', 'failed']
    ])('takes no lock from %s to %s', async (from, to) => {
        expect(await transition([from], to)).toMatchObject({ won: true, steps: ['update'] })
    })
})
