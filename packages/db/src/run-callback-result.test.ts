// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { appendPgCallbackEvent } from './pg-callback-event.ts'
import { commitPgCallbackResult } from './pg-callback-result.ts'
import { createPgStore, type PgDb } from './pg-store.ts'
import {
    CallbackResultBusyError,
    type EvaluatedCallbackResult,
    isSqliteBusy,
    sqliteCode,
    sqlState
} from './run-callback-result.ts'
import { appendSqliteCallbackEvent } from './sqlite-callback-event.ts'
import { commitSqliteCallbackResult } from './sqlite-callback-result.ts'
import { createSqliteStore, type SqliteDriver } from './sqlite-store.ts'

const failure = (code: unknown) => Object.assign(new Error('driver failure'), { code })
const wrapped = (cause: unknown) => new Error('query failed', { cause })

describe('databaseTime', () => {
    it.each([undefined, null, '1796630400000', 1.5, Number.NaN, Number.MAX_SAFE_INTEGER])(
        'refuses the unusable database sample %s on both dialects',
        async (now) => {
            const pg = { execute: async () => ({ rows: [{ now }] }) } as unknown as PgDb
            const sqlite = { db: { all: async () => [{ now }] } } as unknown as SqliteDriver

            for (const store of [createPgStore(pg), createSqliteStore(sqlite)]) {
                await expect(store.databaseTime()).rejects.toThrow('The database returned no usable time')
            }
        }
    )
})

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

describe('appendPgCallbackEvent when the driver fails', () => {
    const id = '0193d1f2-7a00-7000-8000-0000000000c1'
    const append = (error: Error, unusable: Partial<EvaluatedCallbackResult> = {}) => {
        const db = { transaction: () => Promise.reject(error) } as unknown as PgDb
        const hash = 'a'.repeat(64)
        const expiresAt = new Date('2026-12-07T11:00:00Z')
        return appendPgCallbackEvent(db, {
            runId: id,
            orgId: id,
            projectId: id,
            releaseId: id,
            hash,
            expiresAt,
            ...unusable
        }).catch((thrown: Error) => thrown)
    }

    it.each([
        ['an id that is not a UUID', { runId: 'abc' }],
        ['a short hash', { hash: 'abc' }],
        ['a five-digit year', { expiresAt: new Date('+010000-01-01T00:00:00Z') }]
    ])('refuses %s without touching the database', async (_case, unusable) => {
        expect(await append(new Error('must not be reached'), unusable)).toBe('refused')
    })

    it.each(['55P03', '40P01', '57014'])('reports %s as busy', async (code) => {
        expect(await append(wrapped(failure(code)))).toBeInstanceOf(CallbackResultBusyError)
    })

    it('names the SQLSTATE and nothing else of any other driver error', async () => {
        const thrown = (await append(wrapped(failure('42501')))) as Error

        expect(thrown.message).toBe(
            'Could not add the callback event (SQLSTATE 42501). Retry or contact an administrator.'
        )
        expect(thrown.cause).toBeUndefined()
    })
})

describe('sqliteCode', () => {
    it.each([
        ['on the error', failure('SQLITE_FULL'), 'SQLITE_FULL'],
        ['on the cause', wrapped(failure('SQLITE_READONLY_DBMOVED')), 'SQLITE_READONLY_DBMOVED'],
        ['with a digit', failure('SQLITE_IOERR_GETTEMPPATH2'), 'SQLITE_IOERR_GETTEMPPATH2'],
        [
            'on the cause behind another code',
            Object.assign(wrapped(failure('SQLITE_FULL')), { code: 'X' }),
            'SQLITE_FULL'
        ]
    ])('reads a code %s', (_case, error, expected) => {
        expect(sqliteCode(error)).toBe(expected)
    })

    it.each([
        ['an error without a code', new Error('D1_ERROR: database is locked: SQLITE_BUSY')],
        ['a code that is not a string', failure(5)],
        ['a code that only prints as one', failure(['SQLITE_FULL'])],
        ['a bare prefix', failure('SQLITE_')],
        ['a code with more around it', failure('SQLITE_FULL\nparams')],
        ['a code with text before it', failure('params SQLITE_FULL')],
        ['a lower-case code', failure('SQLITE_full')],
        ['a Node code', wrapped(failure('EPIPE'))],
        ['null', null]
    ])('returns nothing for %s', (_case, error) => {
        expect(sqliteCode(error)).toBeUndefined()
    })

    it.each([
        ['SQLITE_BUSY', true],
        ['SQLITE_BUSY_SNAPSHOT', true],
        ['SQLITE_BUSY_RECOVERY', true],
        ['SQLITE_BUSYNESS', false],
        ['SQLITE_LOCKED', false],
        [undefined, false]
    ])('counts %s as busy: %s', (code, busy) => {
        expect(isSqliteBusy(code)).toBe(busy)
    })
})

describe('the SQLite callback writers when the driver fails', () => {
    const id = '0193d1f2-7a00-7000-8000-0000000000c1'
    const event = {
        runId: id,
        orgId: id,
        projectId: id,
        releaseId: id,
        hash: 'a'.repeat(64),
        expiresAt: new Date('2026-12-07T11:00:00Z')
    }
    const writers = [
        {
            writer: 'result',
            write: (driver: SqliteDriver) =>
                commitSqliteCallbackResult(driver, {
                    ...event,
                    version: 1,
                    from: 'running',
                    to: 'succeeded'
                }),
            message: (code: string) =>
                `Could not commit the callback result${code}. Read the current run before retrying.`
        },
        {
            writer: 'event',
            write: (driver: SqliteDriver) => appendSqliteCallbackEvent(driver, event),
            message: (code: string) =>
                `Could not add the callback event${code}. Retry or contact an administrator.`
        }
    ]
    const failing = (error: Error) =>
        ({
            atomic: () => Promise.reject(error),
            atomicResult: () => Promise.reject(error),
            // The result writer then looks for triggers, and finds none.
            db: { all: async () => [{ main: 0, temp: 0 }] }
        }) as unknown as SqliteDriver

    describe.each(writers)('writing the $writer', ({ write, message }) => {
        it.each([
            ['the SQLite code', wrapped(failure('SQLITE_FULL')), ' (SQLITE_FULL)'],
            ['the code of a failed COMMIT', failure('SQLITE_IOERR_WRITE'), ' (SQLITE_IOERR_WRITE)'],
            ['no code it does not have', new Error('D1_ERROR: database is locked: SQLITE_BUSY'), '']
        ])('names %s and nothing else of the driver error', async (_case, error, code) => {
            const thrown = (await write(failing(error)).catch((caught: Error) => caught)) as Error

            expect(thrown).not.toBeInstanceOf(CallbackResultBusyError)
            expect(thrown.message).toBe(message(code))
            expect(thrown.cause).toBeUndefined()
        })

        it.each(['SQLITE_BUSY', 'SQLITE_BUSY_SNAPSHOT'])('reports %s as busy', async (code) => {
            await expect(write(failing(wrapped(failure(code))))).rejects.toBeInstanceOf(
                CallbackResultBusyError
            )
        })
    })
})
