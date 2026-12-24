// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { commitPgCallbackResult } from './pg-callback-result.ts'
import type { PgDb } from './pg-store.ts'
import { type EvaluatedCallbackResult, sqlState } from './run-callback-result.ts'

const failure = (code: unknown) => Object.assign(new Error('driver failure'), { code })
const wrapped = (cause: unknown) => new Error('query failed', { cause })

describe('sqlState', () => {
    it.each([
        ['on the error', failure('42501'), '42501'],
        ['on the cause', wrapped(failure('23505')), '23505'],
        ['with letters', failure('40P01'), '40P01'],
        ['on the cause behind another code', Object.assign(wrapped(failure('42501')), { code: 'X' }), '42501']
    ])('reads a code %s', (_case, error, expected) => {
        expect(sqlState(error)).toBe(expected)
    })

    it.each([
        ['an error without a code', new Error('driver failure')],
        ['a cause without a code', wrapped(new Error('driver failure'))],
        ['a code that is not a string', failure(42501)],
        ['a code that only prints as one', failure(['42501'])],
        ['a short code', failure('4250')],
        ['a long code', failure('425011')],
        ['a lower-case code', failure('40p01')],
        ['a code with more around it', failure('42501\nparams')],
        ['a malformed code on the cause', wrapped(failure('run.busy'))],
        ['a Node code of the same length', failure('EPIPE')],
        ['a Node code of the same length on the cause', wrapped(failure('EPIPE'))],
        ['null', null],
        ['undefined', undefined]
    ])('returns nothing for %s', (_case, error) => {
        expect(sqlState(error)).toBeUndefined()
    })
})

describe('commitPgCallbackResult when the driver fails', () => {
    const id = '0193d1f2-7a00-7000-8000-0000000000c1'
    const input: EvaluatedCallbackResult = {
        runId: id,
        orgId: id,
        projectId: id,
        releaseId: id,
        version: 1,
        from: 'running',
        to: 'succeeded',
        hash: 'a'.repeat(64),
        expiresAt: new Date('2026-12-07T11:00:00Z')
    }
    const commit = (error: Error) => {
        const db = { transaction: () => Promise.reject(error) } as unknown as PgDb
        return commitPgCallbackResult(db, input).catch((thrown: Error) => thrown)
    }

    it.each([
        ['the SQLSTATE', wrapped(failure('42501')), ' (SQLSTATE 42501)'],
        ['no code it does not have', new Error('driver failure'), '']
    ])('names %s and nothing else of the driver error', async (_case, error, code) => {
        const thrown = (await commit(error)) as Error

        expect(thrown.message).toBe(
            `Could not commit the callback result${code}. Retry or contact an administrator.`
        )
        expect(thrown.cause).toBeUndefined()
    })
})
