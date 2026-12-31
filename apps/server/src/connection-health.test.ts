// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { uuidv7Generator } from '@grantgate/core'
import { type ConnectionRow, type JobRow, openSqlite, type Store } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
    CONNECTION_HEALTH_JOB,
    HEALTH_INTERVAL_MS,
    healthCheckHandler,
    healthChecks
} from './connection-health.ts'
import { createConnectionTester } from './connection-test.ts'
import type { TestResult } from './connector-runtime.ts'
import { createJobRunner } from './jobs.ts'
import { createScheduler } from './scheduler.ts'

let now = new Date('2026-12-11T10:00:00Z')
const clock = { now: () => now }
const ids = uuidv7Generator(clock)

const found = (status: TestResult['status'], detail: string | null = null): TestResult => ({
    status,
    detail,
    checks: [{ id: 'app', status: status === 'ok' ? 'ok' : 'fail', message: detail ?? 'Signed in.' }],
    checkedAt: now
})

describe('connection health', () => {
    let dir: string
    let store: Store
    let tested: Array<{ id: string; rowVersion: number; signal?: AbortSignal }>
    let answer: (connection: ConnectionRow) => TestResult | undefined
    const org = ids.next()

    beforeEach(() => {
        now = new Date('2026-12-11T10:00:00Z')
        dir = mkdtempSync(join(tmpdir(), 'grant-health-'))
        store = openSqlite(join(dir, 'grant.db'))
        tested = []
        answer = () => found('ok')
    })

    afterEach(async () => {
        await store.close()
        rmSync(dir, { recursive: true, force: true })
    })

    const create = async (kind = 'github', orgId = org) => {
        const id = ids.next()

        await store.createConnection({
            id,
            orgId,
            kind,
            name: `${kind} ${id.slice(-6)}`,
            config: { clientId: 'Iv1.abc' },
            connectorVersion: '0.1.0',
            createdBy: 'alice',
            now,
            secrets: []
        })
        return id
    }

    const tester = () =>
        createConnectionTester({
            store,
            test: async (connection, signal) => {
                tested.push({ id: connection.id, rowVersion: connection.rowVersion, signal })
                return answer(connection)
            }
        })

    const scan = (kinds = ['github']) => healthChecks({ store, ids, kinds }).run(now)
    const healthJobs = async () =>
        (await store.listJobs()).filter((job) => job.type === CONNECTION_HEALTH_JOB) as JobRow[]

    const runner = (shared = tester()) =>
        createJobRunner({
            store,
            handlers: { [CONNECTION_HEALTH_JOB]: healthCheckHandler({ store, tester: shared }) },
            worker: 'w1',
            concurrency: 4,
            pollMs: 10,
            clock,
            log: { warn: () => {}, error: () => {} }
        })

    const work = async (jobs = runner()) => {
        await jobs.poll()
        await jobs.idle()
    }

    it('queues one check for each testable connection never checked, in every organization', async () => {
        const mine = await create()
        const elsewhere = await create('github', ids.next())
        await create('http')

        await scan()
        await scan()

        expect(await healthJobs()).toMatchObject([
            {
                orgId: org,
                payload: { connectionId: mine },
                dedupeKey: `conn:${mine}:health`,
                maxAttempts: 1,
                status: 'pending'
            },
            { payload: { connectionId: elsewhere }, dedupeKey: `conn:${elsewhere}:health` }
        ])
        expect(await healthJobs()).toHaveLength(2)
    })

    it('tests a queued connection and records what it found', async () => {
        const id = await create()
        answer = () => found('error', 'GitHub refused the App’s key.')

        await scan()
        await work()

        expect(tested).toMatchObject([{ id, rowVersion: 1 }])
        expect(tested[0]?.signal).toBeInstanceOf(AbortSignal)
        expect(await store.getConnection({ orgId: org }, id)).toMatchObject({
            status: 'error',
            statusDetail: 'GitHub refused the App’s key.',
            lastCheckedAt: now
        })
        expect(await healthJobs()).toMatchObject([{ status: 'succeeded' }])
    })

    it('checks a connection again once its last check is 15 minutes old', async () => {
        const id = await create()

        await scan()
        await work()
        now = new Date(now.getTime() + HEALTH_INTERVAL_MS - 1000)
        await scan()
        expect((await healthJobs()).filter((job) => job.status === 'pending')).toEqual([])

        now = new Date(now.getTime() + 2000)
        await scan()
        await work()

        expect(tested.map((item) => item.id)).toEqual([id, id])
    })

    it('checks a connection soon after its settings change', async () => {
        const id = await create()

        await scan()
        await work()
        expect(
            await store.updateConnection(
                { orgId: org },
                {
                    id,
                    expectedRowVersion: 1,
                    config: { clientId: 'Iv1.new' },
                    movesAddress: false,
                    by: 'alice',
                    now
                }
            )
        ).toMatchObject({ status: 'updated' })

        await scan()
        await work()

        expect(tested).toMatchObject([
            { id, rowVersion: 1 },
            { id, rowVersion: 2 }
        ])
        expect(await store.getConnection({ orgId: org }, id)).toMatchObject({
            status: 'ok',
            lastCheckedAt: now
        })
    })

    it('queues a check that keeps failing once per interval, and a changed connection at once', async () => {
        const id = await create()
        const scanner = healthChecks({ store, ids, kinds: ['github'] })
        const failing = createJobRunner({
            store,
            handlers: {
                [CONNECTION_HEALTH_JOB]: async () => {
                    throw new Error('database is locked')
                }
            },
            worker: 'w1',
            concurrency: 4,
            pollMs: 10,
            clock,
            log: { warn: () => {}, error: () => {} }
        })
        const fail = async () => {
            await failing.poll()
            await failing.idle()
        }

        await scanner.run(now)
        await fail()
        now = new Date(now.getTime() + 60_000)
        await scanner.run(now)
        expect(await healthJobs()).toMatchObject([{ status: 'dead' }])

        // A change is a new version: checked at once.
        expect(
            await store.updateConnection(
                { orgId: org },
                {
                    id,
                    expectedRowVersion: 1,
                    config: { clientId: 'Iv1.new' },
                    movesAddress: false,
                    by: 'alice',
                    now
                }
            )
        ).toMatchObject({ status: 'updated' })
        await scanner.run(now)
        expect(await healthJobs()).toHaveLength(2)
        await fail()

        // The same version again only once the interval has passed.
        now = new Date(now.getTime() + HEALTH_INTERVAL_MS - 1000)
        await scanner.run(now)
        expect(await healthJobs()).toHaveLength(2)
        now = new Date(now.getTime() + 1000)
        await scanner.run(now)
        expect(await healthJobs()).toHaveLength(3)
    })

    it('does nothing for a connection deleted since its check was queued', async () => {
        const id = await create()

        await scan()
        expect(await store.deleteConnection({ orgId: org }, id)).toMatchObject({ status: 'deleted' })
        await work()

        expect(tested).toEqual([])
        expect(await healthJobs()).toMatchObject([{ status: 'succeeded' }])
    })

    it('gives up at once on a job that names no connection', async () => {
        await store.enqueue({
            id: ids.next(),
            orgId: org,
            type: CONNECTION_HEALTH_JOB,
            payload: {},
            runAt: now,
            maxAttempts: 3
        })
        await work()

        expect(await healthJobs()).toMatchObject([
            { status: 'dead', lastError: { code: 'invalid_payload', retryable: false } }
        ])
    })

    it('shares a running test with the Test button instead of testing the same version twice', async () => {
        const id = await create()
        let release = () => {}
        const held = new Promise<void>((resolve) => {
            release = resolve
        })
        const shared = createConnectionTester({
            store,
            test: async (connection) => {
                tested.push({ id: connection.id, rowVersion: connection.rowVersion })
                await held
                return found('degraded', 'The App is not installed anywhere yet.')
            }
        })
        const row = (await store.getConnection({ orgId: org }, id)) as ConnectionRow
        const pressed = shared.test(row, { admit: () => true })

        let asked = 0
        const counted = {
            test: (...args: Parameters<typeof shared.test>) => {
                asked += 1
                return shared.test(...args)
            }
        }

        await scan()
        const jobs = runner(counted)
        await jobs.poll()
        // The job asks while the button's test is still running.
        await expect.poll(() => asked).toBe(1)
        release()
        await jobs.idle()

        expect(await pressed).toMatchObject({ result: { status: 'degraded' }, recorded: true })
        expect(tested).toHaveLength(1)
        expect(await healthJobs()).toMatchObject([{ status: 'succeeded' }])
    })

    it('runs the scan from the scheduler when it starts, then at its interval', async () => {
        const id = await create()
        const scheduler = createScheduler({
            tasks: [healthChecks({ store, ids, kinds: ['github'] })],
            clock,
            log: { error: () => {} }
        })

        await scheduler.tick()
        expect(await healthJobs()).toHaveLength(1)
        await work()

        // Within the scan interval: not scanned again, even with a connection due.
        await create()
        await scheduler.tick()
        expect(await healthJobs()).toHaveLength(1)

        now = new Date(now.getTime() + 60_000)
        await scheduler.tick()
        expect(
            (await healthJobs()).map((job) => (job.payload as { connectionId: string }).connectionId)
        ).toContain(id)
        expect(await healthJobs()).toHaveLength(2)
    })
})
