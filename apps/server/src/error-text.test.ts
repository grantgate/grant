// SPDX-License-Identifier: Apache-2.0
import { ConnectorError } from '@grantgate/connector-sdk'
import { uuidv7Generator } from '@grantgate/core'
import type { JobRow } from '@grantgate/db'
import { pino } from 'pino'
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'
import { errorFields, GrantError, grantText, logFields, safeErrors, withCode } from './error-text.ts'
import { createJobRunner, DeferJob, type JobRunnerOptions, PermanentJobError } from './jobs.ts'
import { capturedLog, DRIVER, driverError, SECRET } from './leak.fixtures.ts'
import { createScheduler } from './scheduler.ts'
import { KekMissingError } from './secret-vault.ts'

const clock = { now: () => new Date('2026-12-11T10:00:00Z') }
const ids = uuidv7Generator(clock)

let consoleSpies: MockInstance[]

beforeEach(() => {
    consoleSpies = (['log', 'warn', 'error'] as const).map((level) =>
        vi.spyOn(console, level).mockImplementation(() => {})
    )
})

afterEach(() => {
    for (const spy of consoleSpies) {
        expect(spy).not.toHaveBeenCalled()
    }
    vi.restoreAllMocks()
})

describe('what may be said of a failure', () => {
    it('keeps the text of Grant’s own errors, chosen by their class', () => {
        const refused = new ConnectorError('auth_failed', 'The key was refused.', {
            retryable: false,
            sentToProvider: 'no',
            hint: 'Paste it again.'
        })

        expect(grantText(refused)).toBe('The key was refused. Paste it again.')
        expect(grantText(new PermanentJobError('x', 'No connection.'))).toBe('No connection.')
        expect(grantText(new KekMissingError('0123456789abcdef'))).toContain('No GRANT_MASTER_KEY has id')
        expect(logFields(new GrantError('Set GRANT_X.'))).toEqual({
            errorName: 'GrantError',
            reason: 'Set GRANT_X.'
        })
    })

    it('says nothing of any other, not even of one that looks like Grant’s', () => {
        const lookalike = Object.assign(new Error(`Grant could not: ${SECRET}`), { name: 'ConnectorError' })

        expect(grantText(lookalike)).toBeUndefined()
        expect(grantText(SECRET)).toBeUndefined()
        expect(logFields(driverError())).toEqual(DRIVER)
        expect(withCode('It failed.', driverError('28P01'))).toBe('It failed. (code 28P01)')
        expect(withCode('It failed.', new Error(SECRET))).toBe('It failed.')
    })

    it.each([
        '3D000',
        'ENOTFOUND',
        'ERR_INVALID_URL',
        'EACCES',
        'SELF_SIGNED_CERT_IN_CHAIN',
        'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
        'UNABLE_TO_GET_ISSUER_CERT',
        'CERT_NOT_YET_VALID',
        'CERT_UNTRUSTED',
        'INVALID_CA'
    ])('writes the code %s, which tells an operator what to fix', (code) => {
        expect(errorFields(driverError(code)).code).toBe(code)
    })
})

describe('a logger with safeErrors', () => {
    const lines: string[] = []
    const log = pino(
        { base: null, timestamp: false, ...safeErrors },
        { write: (line: string) => lines.push(line) }
    )
    const refused = new ConnectorError(
        'unavailable',
        'Could not reach it.',
        { retryable: true, sentToProvider: 'no', providerMessage: SECRET },
        driverError()
    )

    it.each<[string, () => void, string]>([
        ['under err', () => log.error({ err: refused }, 'failed'), 'failed'],
        ['under err, with no message', () => log.error({ err: refused }), 'an error was logged'],
        ['as the first argument', () => log.error(refused, 'failed'), 'failed'],
        ['alone', () => log.error(refused), 'an error was logged'],
        ['on a child', () => log.child({}).warn({ err: refused }), 'an error was logged']
    ])('writes an error %s by class, code and Grant’s own words only', (_, write, message) => {
        lines.length = 0

        write()

        expect(lines.join('')).not.toContain(SECRET)
        expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({
            err: {
                errorName: 'ConnectorError',
                causeName: 'DrizzleQueryError',
                code: 'ECONNREFUSED',
                reason: 'Could not reach it.'
            },
            msg: message
        })
    })

    it('leaves a line without an error as it was', () => {
        lines.length = 0

        log.info({ port: 1 }, 'listening')
        log.info('ready')

        expect(lines.map((line) => JSON.parse(line))).toEqual([
            { level: 30, port: 1, msg: 'listening' },
            { level: 30, msg: 'ready' }
        ])
    })
})

describe('the job runner’s log and job rows', () => {
    const job: JobRow = {
        id: ids.next(),
        orgId: ids.next(),
        type: 'probe',
        status: 'running',
        attempts: 1,
        maxAttempts: 3,
        payload: {},
        dedupeKey: null,
        runAt: clock.now(),
        createdAt: clock.now(),
        lastError: null
    }

    async function runOnce(handler: () => Promise<void>, store: Partial<JobRunnerOptions['store']> = {}) {
        const captured = capturedLog()
        const stored: unknown[] = []
        const jobs = createJobRunner({
            store: {
                claimJobs: async () => [job],
                completeJob: async () => true,
                failJob: async (_claim, failure) => {
                    stored.push(failure)
                    return true
                },
                deferJob: async () => true,
                ...store
            },
            handlers: { probe: handler },
            worker: 'w1',
            concurrency: 1,
            pollMs: 10,
            clock,
            log: captured.log,
            random: () => 0
        })

        await jobs.poll()
        await jobs.idle()
        expect(captured.text() + JSON.stringify(stored)).not.toContain(SECRET)

        return { entries: captured.entries(), stored }
    }

    const about = { jobId: job.id, type: 'probe' }

    it('stores a fixed sentence with the code, and logs what was thrown by class', async () => {
        const { entries, stored } = await runOnce(async () => {
            throw driverError()
        })
        const failure = {
            code: 'internal',
            message:
                'The job failed unexpectedly. If it keeps failing, find it by its id in the server log and check the database and the connection it uses. (code ECONNREFUSED)',
            retryable: true
        }

        expect(stored).toEqual([failure])
        expect(entries).toMatchObject([{ ...about, ...failure, thrown: DRIVER }])
    })

    it('says when a finished job could not be recorded', async () => {
        const { entries } = await runOnce(async () => {}, {
            completeJob: () => Promise.reject(driverError())
        })

        expect(entries).toMatchObject([{ ...about, ...DRIVER }])
    })

    it('says when a failure could not be recorded', async () => {
        const { entries } = await runOnce(
            async () => {
                throw new PermanentJobError('invalid_payload', 'A job names no connection.')
            },
            { failJob: () => Promise.reject(driverError()) }
        )

        expect(entries).toMatchObject([
            { message: 'A job names no connection.' },
            { ...about, ...DRIVER, msg: expect.stringContaining('cannot record a job failure') }
        ])
    })

    it('says when a waiting job could not be put back', async () => {
        const { entries } = await runOnce(
            async () => {
                throw new DeferJob(clock.now(), 'Another job holds the card.')
            },
            { deferJob: () => Promise.reject(driverError()) }
        )

        expect(entries).toMatchObject([{ ...about, ...DRIVER }])
    })

    it('says when no job can be claimed', async () => {
        const captured = capturedLog()
        const jobs = createJobRunner({
            store: {
                claimJobs: () => Promise.reject(driverError()),
                completeJob: async () => true,
                failJob: async () => true,
                deferJob: async () => true
            },
            handlers: { probe: async () => {} },
            worker: 'w1',
            concurrency: 1,
            pollMs: 60_000,
            clock,
            log: captured.log
        })

        jobs.start()
        await vi.waitFor(() => expect(captured.entries()).toHaveLength(1))
        await jobs.stop(1000)

        expect(captured.entries()).toMatchObject([DRIVER])
        expect(captured.text()).not.toContain(SECRET)
    })

    it('says which scheduled task failed, by class', async () => {
        const captured = capturedLog()
        const scheduler = createScheduler({
            tasks: [{ name: 'scan', everyMs: 1000, run: () => Promise.reject(driverError()) }],
            clock,
            log: captured.log
        })

        await scheduler.tick()

        expect(captured.entries()).toMatchObject([{ task: 'scan', ...DRIVER }])
        expect(captured.text()).not.toContain(SECRET)
    })
})
