// SPDX-License-Identifier: Apache-2.0
// Who asked for a run, from where, and who approved it: the same scenarios on SQLite, D1 and Postgres.

import { type SQL, sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import type { PgDb } from './pg-store.ts'
import type { SqliteDb } from './sqlite-store.ts'
import type { Store } from './store.ts'

describe.each(harnesses)('the people of a run on %s', (_dialect, make) => {
    let harness: Harness
    let store: Store
    let orgId: string
    let projectId: string
    let runId: string
    let requester: string
    const scope = () => ({ orgId })

    const execute = async (statement: SQL) => {
        const { db, provider } = store.authDatabase
        await (provider === 'pg' ? (db as PgDb).execute(statement) : (db as SqliteDb).run(statement))
    }

    const account = async (name: string, verified: boolean) => {
        const id = ids.next()
        const at = clock.now().toISOString()
        await execute(sql`INSERT INTO auth_user (id, name, email, email_verified, created_at, updated_at)
            VALUES (${id}, ${name}, ${`${id}@acme.test`}, ${sql.raw(verified ? 'TRUE' : 'FALSE')}, ${at}, ${at})`)
        return id
    }

    const organization = async () => {
        const id = ids.next()
        await execute(sql`INSERT INTO auth_organization (id, name, slug, created_at)
            VALUES (${id}, 'Acme', ${id}, ${clock.now().toISOString()})`)
        return id
    }

    const createRun = async (id: string, actorId: string, source: 'web' | 'api' = 'web') => {
        expect(
            await store.createRun({
                id,
                orgId,
                projectId,
                releaseId: ids.next(),
                actionId: 'ship',
                environmentId: null,
                status: 'awaiting_approval',
                actorId,
                source,
                lockKey: null,
                envKey: null,
                envExclusive: false,
                now: clock.now()
            })
        ).toMatchObject({ created: true })
    }

    const vote = (approverId: string, over: { subjectId?: string; kind?: string; decision?: string } = {}) =>
        execute(sql`INSERT INTO approval
            (id, org_id, subject_type, subject_id, kind, decision, approver_id, source, created_at)
            VALUES (${ids.next()}, ${orgId}, 'run', ${over.subjectId ?? runId}, ${over.kind ?? 'standard'},
                    ${over.decision ?? 'approved'}, ${approverId}, 'web', ${clock.now().toISOString()})`)

    beforeAll(async () => {
        harness = make()
        store = await harness.open()
    })
    afterAll(async () => {
        try {
            await store?.close()
        } finally {
            await harness?.dispose()
        }
    })
    beforeEach(async () => {
        orgId = await organization()
        projectId = ids.next()
        runId = ids.next()
        await store.createProject({
            id: projectId,
            orgId,
            slug: `people-${projectId}`,
            name: 'People',
            now: clock.now()
        })
        requester = await account('Alex Reyes', true)
        await createRun(runId, `user:${requester}`, 'api')
    })

    it('names who asked, from where, and who approved', async () => {
        const first = await account('Sam Ito', true)
        const second = await account('Kim Park', false)
        const other = ids.next()
        await createRun(other, `user:${requester}`)
        await vote(second)
        await vote(first)
        await vote(await account('Declined', true), { decision: 'rejected' })
        await vote(await account('Broke glass', true), { kind: 'break_glass' })
        await vote(await account('Another run', true), { subjectId: other })

        expect(await store.getRunPeople(scope(), runId)).toEqual({
            source: 'api',
            requester: { id: requester, name: 'Alex Reyes', email: `${requester}@acme.test` },
            // By user id. An address nobody has proved is theirs is not given.
            approvers: [
                { id: first, name: 'Sam Ito', email: `${first}@acme.test` },
                { id: second, name: 'Kim Park', email: null }
            ]
        })
    })

    it('keeps an approval whose account is gone, without a name', async () => {
        const gone = ids.next()
        await vote(gone)

        expect((await store.getRunPeople(scope(), runId))?.approvers).toEqual([
            { id: gone, name: null, email: null }
        ])
    })

    it.each([
        ['an actor that is not a person', 'token:abc'],
        ['a person Grant no longer has', `user:${ids.next()}`],
        ['an id it cannot read', 'user:someone']
    ])('has no requester for %s', async (_case, actorId) => {
        const id = ids.next()
        await createRun(id, actorId)

        expect(await store.getRunPeople(scope(), id)).toEqual({
            source: 'web',
            requester: null,
            approvers: []
        })
    })

    it('reads a run of its own organization only', async () => {
        const elsewhere = await organization()

        expect(await store.getRunPeople({ orgId: elsewhere }, runId)).toBeUndefined()
        expect(await store.getRunPeople(scope(), ids.next())).toBeUndefined()
        expect(await store.getRunPeople(scope(), 'invalid')).toBeUndefined()
        expect(await store.getRunPeople({ orgId: 'invalid' }, runId)).toBeUndefined()
        await execute(sql`UPDATE project SET org_id = ${elsewhere} WHERE id = ${projectId}`)
        expect(await store.getRunPeople(scope(), runId)).toBeUndefined()
    })
})
