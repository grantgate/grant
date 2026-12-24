// SPDX-License-Identifier: Apache-2.0
// What commitRunRejection makes of database failures, against stub databases, for runs without a server.

import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'
import { createPgRunRejectionStore } from './pg-run-rejection.ts'
import type { PgDb } from './pg-store.ts'
import { type EvaluatedRejection, RunRejectionBusyError } from './run-rejection.ts'
import { commitSqliteRunRejection } from './sqlite-run-rejection.ts'
import type { SqliteDriver } from './sqlite-store.ts'

const id = '0193d1f2-7a00-7000-8000-0000000000c1'
const scope = { orgId: id }
const input: EvaluatedRejection = {
    voteId: id,
    runId: id,
    projectId: id,
    runVersion: 1,
    requesterActorId: 'user:alice',
    actionId: 'ship',
    environmentId: null,
    approvalsRequired: 1,
    expiresAt: new Date('2026-12-07T11:00:00Z'),
    approvedBy: [],
    observed: [{ userId: id, membership: { orgRole: 'owner', verifiedEmail: null, projectRoles: [] } }],
    session: {
        sessionId: id,
        userId: id,
        createdAt: new Date('2026-12-07T09:00:00Z'),
        validUntil: Date.parse('2026-12-07T11:00:00Z')
    },
    admittedRevisionId: id,
    admittedHash: 'a'.repeat(64),
    admittedDocument: '{"private":"admitted"}',
    policyRevisionId: id,
    policyHash: 'b'.repeat(64),
    policyDocument: '{"private":"policy"}',
    releaseId: id,
    releaseRevision: 1,
    releaseRowVersion: 1,
    stepUpUntil: null,
    comment: 'A private comment'
}

/** A driver error as Drizzle wraps it: its message quotes the bound values. */
const failure = (code?: string) =>
    new Error(`Failed query, params: ${input.comment},${input.policyDocument},${id}`, {
        cause: Object.assign(new Error('driver failure'), { code })
    })
const caught = (write: Promise<boolean>) => write.catch((error: Error) => error)

const busy = new RunRejectionBusyError()
const generic = (code: string) =>
    new Error(`Could not commit the run rejection${code}. Read the current run before retrying.`)

function expectOnly(thrown: unknown, expected: Error) {
    expect(thrown).toStrictEqual(expected)
    expect((thrown as Error).cause).toBeUndefined()
}

it('names the busy error run.busy and says what to do', () => {
    expect(busy).toMatchObject({
        code: 'run.busy',
        message: 'Nothing was recorded because the database is busy. Send the rejection again.'
    })
})

describe('commitRunRejection on PostgreSQL', () => {
    /** Every row is found until the session lock, whose savepoint ends as `sessionLock` does. */
    function commit(sessionLock: () => Promise<unknown>) {
        const dialect = new PgDialect()
        const statements: string[] = []
        const tx = {
            execute: async (query: SQL) => {
                statements.push(dialect.sqlToQuery(query).sql)
                return { rows: [{ id, current: true }], rowCount: 1 }
            },
            transaction: sessionLock
        }
        const db = { transaction: (work: (handle: unknown) => unknown) => work(tx) } as unknown as PgDb
        return { statements, answer: caught(createPgRunRejectionStore(db).commitRunRejection(scope, input)) }
    }

    it('waits for the run lock under the capped timeouts, then drops to 1 ms', async () => {
        const { statements, answer } = commit(async () => 'missing')

        expect(await answer).toBe(false)
        expect(statements.slice(0, 3)).toEqual([
            expect.stringContaining("('lock_timeout', 250), ('statement_timeout', 2000)"),
            expect.stringContaining('pg_advisory_xact_lock('),
            "SET LOCAL lock_timeout = '1ms'"
        ])
    })

    it('reports a busy session lock as busy, not as changed evidence', async () => {
        expectOnly(await commit(() => Promise.reject(failure('55P03'))).answer, busy)
    })

    const failing = (error: Error) => {
        const db = { transaction: () => Promise.reject(error) } as unknown as PgDb
        return caught(createPgRunRejectionStore(db).commitRunRejection(scope, input))
    }

    it.each(['55P03', '40P01', '57014'])('reports %s as busy, wrapped or not', async (code) => {
        expectOnly(await failing(failure(code)), busy)
        expectOnly(await failing(Object.assign(new Error('driver failure'), { code })), busy)
    })

    it.each([
        ['the SQLSTATE', '23505', ' (SQLSTATE 23505)'],
        ['no code it does not have', undefined, '']
    ])('names %s and nothing else of any other error', async (_case, code, named) => {
        expectOnly(await failing(failure(code)), generic(named))
    })
})

describe('commitRunRejection on SQLite and D1', () => {
    const failing = (error: Error) => {
        const driver = { atomic: () => Promise.reject(error) } as unknown as SqliteDriver
        return caught(commitSqliteRunRejection(driver, scope, input))
    }

    it.each(['SQLITE_BUSY', 'SQLITE_BUSY_SNAPSHOT'])('reports %s as busy', async (code) => {
        expectOnly(await failing(failure(code)), busy)
    })

    it.each([
        ['the SQLite code', failure('SQLITE_FULL'), ' (SQLITE_FULL)'],
        // D1 tells contention apart only in its message, which does not prove a rollback.
        ['nothing for a D1 error', new Error('D1_ERROR: database is locked: SQLITE_BUSY'), '']
    ])('names %s and nothing else of any other error', async (_case, error, named) => {
        expectOnly(await failing(error), generic(named))
    })
})
