// SPDX-License-Identifier: Apache-2.0
// What the decision writers refuse, and make of database failures, against stub databases without a server.

import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { describe, expect, it, vi } from 'vitest'
import { createPgRunDecisionStore } from './pg-run-decision.ts'
import type { PgDb } from './pg-store.ts'
import {
    type EvaluatedApproval,
    type EvaluatedCancellation,
    type EvaluatedCompletion,
    type EvaluatedRejection,
    RunDecisionBusyError,
    type RunDecisionStore,
    RunIdUnusableError
} from './run-decision.ts'
import {
    commitSqliteRunApproval,
    commitSqliteRunCancellation,
    commitSqliteRunRejection,
    completeSqliteRunApproval
} from './sqlite-run-decision.ts'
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

const approval: EvaluatedApproval = { ...input, approvalsRequired: 2, approvals: 1 }

const completion: EvaluatedCompletion = {
    ...input,
    approvals: 1,
    timeWindow: { from: 0, until: Date.parse('2026-12-07T11:00:00Z') },
    rerun: 'after_failure',
    dispatchJobId: id
}

const cancellation: EvaluatedCancellation = {
    runId: id,
    projectId: id,
    runVersion: 1,
    status: 'queued',
    requesterActorId: input.requesterActorId,
    session: input.session,
    access: { userId: id, orgRole: 'owner', verifiedEmail: null, roles: [] },
    qualifyingRoles: null,
    comment: 'A private comment'
}

const sqliteWriter = (driver: SqliteDriver): Omit<RunDecisionStore, 'getRunDecisionRevision'> => ({
    commitRunCancellation: (org, evidence) => commitSqliteRunCancellation(driver, org, evidence),
    commitRunRejection: (org, evidence) => commitSqliteRunRejection(driver, org, evidence),
    commitRunApproval: (org, evidence) => commitSqliteRunApproval(driver, org, evidence),
    completeRunApproval: (org, evidence) => completeSqliteRunApproval(driver, org, evidence)
})

type Writer = ReturnType<typeof sqliteWriter>

/** Each write, the word its messages use for it, and whether it recorded anything. */
const decisions = [
    ['rejection', 'rejection', (writer: Writer) => writer.commitRunRejection(scope, input)],
    ['approval', 'approval', (writer: Writer) => writer.commitRunApproval(scope, approval)],
    [
        'completing approval',
        'approval',
        async (writer: Writer) => (await writer.completeRunApproval(scope, completion)) === 'recorded'
    ],
    ['cancellation', 'cancellation', (writer: Writer) => writer.commitRunCancellation(scope, cancellation)]
] as const

/** A driver error as Drizzle wraps it: its message quotes the bound values. */
const failure = (code?: string) =>
    new Error(`Failed query, params: ${input.comment},${input.policyDocument},${id}`, {
        cause: Object.assign(new Error('driver failure'), { code })
    })
const caught = (write: Promise<boolean>) => write.catch((error: Error) => error)

const generic = (sent: string, code: string) =>
    new Error(`Could not commit the run ${sent}${code}. Read the current run before retrying.`)

function expectOnly(thrown: unknown, expected: Error) {
    expect(thrown).toStrictEqual(expected)
    expect((thrown as Error).cause).toBeUndefined()
}

it.each(['rejection', 'approval', 'cancellation'] as const)(
    'names the busy %s error run.busy and says what to do',
    (sent) => {
        expect(new RunDecisionBusyError(sent)).toMatchObject({
            code: 'run.busy',
            message: `Nothing was recorded because the database is busy. Send the ${sent} again.`
        })
    }
)

describe.each(decisions)('committing a %s on PostgreSQL', (_write, sent, send) => {
    const busy = new RunDecisionBusyError(sent)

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
        return { statements, answer: caught(send(createPgRunDecisionStore(db))) }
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
        return caught(send(createPgRunDecisionStore(db)))
    }

    it.each(['55P03', '40P01', '57014'])('reports %s as busy, wrapped or not', async (code) => {
        expectOnly(await failing(failure(code)), busy)
        expectOnly(await failing(Object.assign(new Error('driver failure'), { code })), busy)
    })

    it.each([
        ['the SQLSTATE', '23505', ' (SQLSTATE 23505)'],
        ['no code it does not have', undefined, '']
    ])('names %s and nothing else of any other error', async (_case, code, named) => {
        expectOnly(await failing(failure(code)), generic(sent, named))
    })
})

describe.each(decisions)('committing a %s on SQLite and D1', (_write, sent, send) => {
    const busy = new RunDecisionBusyError(sent)
    const failing = (error: Error) => {
        const atomic = () => Promise.reject(error)
        const driver = { atomic, atomicResult: atomic } as unknown as SqliteDriver
        return caught(send(sqliteWriter(driver)))
    }

    it.each(['SQLITE_BUSY', 'SQLITE_BUSY_SNAPSHOT'])('reports %s as busy', async (code) => {
        expectOnly(await failing(failure(code)), busy)
    })

    it.each([
        ['the SQLite code', failure('SQLITE_FULL'), ' (SQLITE_FULL)'],
        // D1 tells contention apart only in its message, which does not prove a rollback.
        ['nothing for a D1 error', new Error('D1_ERROR: database is locked: SQLITE_BUSY'), '']
    ])('names %s and nothing else of any other error', async (_case, error, named) => {
        expectOnly(await failing(error), generic(sent, named))
    })
})

describe.each([
    [
        'PostgreSQL',
        (reached: () => Promise<never>) =>
            createPgRunDecisionStore({ transaction: reached } as unknown as PgDb)
    ],
    [
        'SQLite and D1',
        (reached: () => Promise<never>) =>
            sqliteWriter({ atomic: reached, atomicResult: reached } as unknown as SqliteDriver)
    ]
])('the account id on %s', (_dialect, make) => {
    const writes = (userId: unknown) => {
        const reached = vi.fn(() => Promise.reject(failure()))
        const writer = make(reached)
        const session = { ...input.session, userId: userId as string }

        return {
            reached,
            all: [
                () => writer.commitRunRejection(scope, { ...input, session }),
                () => writer.commitRunApproval(scope, { ...approval, session }),
                () => writer.completeRunApproval(scope, { ...completion, session }),
                () => writer.commitRunCancellation(scope, { ...cancellation, session })
            ]
        }
    }

    it.each([
        ['no UUID', 'imported-account'],
        ['empty', ''],
        ['in capitals', id.toUpperCase()]
    ])('refuses one that is %s for good, before reaching the database', async (_case, userId) => {
        const { reached, all } = writes(userId)

        for (const write of all) await expect(write()).rejects.toThrow(RunIdUnusableError)
        expect(reached).not.toHaveBeenCalled()
    })

    it('leaves one that is not text to the checks of the evidence', async () => {
        const { reached, all } = writes(42)

        expect(await Promise.all(all.map((write) => write()))).toEqual([false, false, 'stale', false])
        expect(reached).not.toHaveBeenCalled()
    })
})

describe.each([
    [
        'PostgreSQL',
        (reached: () => Promise<never>) =>
            createPgRunDecisionStore({ transaction: reached } as unknown as PgDb)
    ],
    [
        'SQLite and D1',
        (reached: () => Promise<never>) =>
            sqliteWriter({ atomic: reached, atomicResult: reached } as unknown as SqliteDriver)
    ]
])('the approval count on %s', (_dialect, make) => {
    const other = '0193d1f2-7a00-7000-8000-0000000000c2'
    const withOther = {
        approvedBy: [other],
        observed: [...input.observed, { userId: other, membership: null }]
    }
    function commit(patch: Partial<EvaluatedApproval>) {
        const reached = vi.fn(() => Promise.reject(failure()))
        const writer = make(reached)
        const answer = writer.commitRunApproval(scope, { ...approval, approvalsRequired: 3, ...patch })
        return { reached, answer }
    }

    it.each([3, 4])('throws for %s of 3 before reaching the database', async (approvals) => {
        const { reached, answer } = commit({ approvals })

        await expect(answer).rejects.toThrow('this approval would complete the quorum')
        expect(reached).not.toHaveBeenCalled()
    })

    it.each([
        ['none', { approvals: 0 }],
        ['a negative count', { approvals: -1 }],
        ['a fraction', { approvals: 1.5 }],
        ['not a number', { approvals: Number.NaN }],
        ['text', { approvals: '1' as unknown as number }],
        ['more than the history and this vote', { approvals: 2 }],
        ['a repeated approver counted twice', { ...withOther, approvedBy: [other, other], approvals: 3 }],
        ['a malformed id alone', { voteId: 'vote', approvals: 1 }],
        ['a malformed id, before looking at a quorum-completing count', { voteId: 'vote', approvals: 5 }]
    ])('refuses %s as false before reaching the database', async (_case, patch) => {
        const { reached, answer } = commit({ approvalsRequired: 5, ...patch })

        expect(await answer).toBe(false)
        expect(reached).not.toHaveBeenCalled()
    })

    it('sends a count of the history and this vote to the database', async () => {
        const { reached, answer } = commit({ ...withOther, approvals: 2 })

        await expect(answer).rejects.toThrow('Could not commit the run approval.')
        expect(reached).toHaveBeenCalledOnce()
    })

    function complete(patch: Partial<EvaluatedCompletion>) {
        const reached = vi.fn(() => Promise.reject(failure()))
        const evidence = { ...completion, approvalsRequired: 2, ...withOther, approvals: 2, ...patch }
        return { reached, answer: make(reached).completeRunApproval(scope, evidence) }
    }

    it('throws for a completing vote below the quorum, before reaching the database', async () => {
        for (const approvals of [1, 2]) {
            const { reached, answer } = complete({ approvalsRequired: 3, approvals })
            await expect(answer).rejects.toThrow('this approval is short of the quorum')
            expect(reached).not.toHaveBeenCalled()
        }
    })

    it.each([
        ['no count', { approvals: 0 }],
        ['a fraction', { approvals: 2.5 }],
        ['a count of text', { approvals: '2' as unknown as number }],
        ['more than the history and this vote', { approvals: 3 }],
        ['a repeated approver counted twice', { approvedBy: [other, other], approvals: 3 }],
        ['a malformed job id', { dispatchJobId: 'job' }],
        ['a job id that is not lowercase', { dispatchJobId: id.toUpperCase() }]
    ])('answers stale for %s of a completing vote, before reaching the database', async (_case, patch) => {
        const { reached, answer } = complete(patch)

        expect(await answer).toBe('stale')
        expect(reached).not.toHaveBeenCalled()
    })

    it.each([
        ['no time window', { timeWindow: undefined }, 'needs a time window'],
        ['a null time window', { timeWindow: null }, 'needs a time window'],
        ['an empty time window', { timeWindow: { from: 1, until: 1 } }, 'needs a time window'],
        ['a fractional bound', { timeWindow: { from: 0.5, until: 1 } }, 'needs a time window'],
        ['no rerun policy', { rerun: undefined }, "needs the action's rerun policy"],
        ['an unknown rerun policy', { rerun: 'never' }, "needs the action's rerun policy"]
    ])('throws for %s, before reaching the database', async (_case, patch, message) => {
        const { reached, answer } = complete(patch as unknown as Partial<EvaluatedCompletion>)

        await expect(answer).rejects.toThrow(message)
        expect(reached).not.toHaveBeenCalled()
    })

    it('sends a completing vote whose count reaches the quorum to the database', async () => {
        const { reached, answer } = complete({})

        await expect(answer).rejects.toThrow('Could not commit the run approval.')
        expect(reached).toHaveBeenCalledOnce()
    })
})
