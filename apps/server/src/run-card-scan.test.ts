// SPDX-License-Identifier: Apache-2.0
import { RUN_CARD_JOB } from '@grantgate/core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runCardScan } from './run-card-scan.ts'
import {
    answer,
    appFor,
    approver,
    clock,
    exec,
    ids,
    orgId,
    post,
    rows,
    setUp,
    store,
    tearDown,
    waiting
} from './run-decision.fixtures.ts'
import type { ScheduledTask } from './scheduler.ts'

beforeEach(setUp)
afterEach(tearDown)

const HOUR = 60 * 60_000
const ago = (ms: number) => new Date(Date.now() - ms)

const scan = (batch?: number) => runCardScan({ store, ids, ...(batch && { batch }) })
const tick = (task: ScheduledTask = scan()) => task.run(clock.now())

/** The runs jobs were queued for, oldest job first. */
const queued = async () =>
    (await store.listJobs())
        .filter(({ type }) => type === RUN_CARD_JOB)
        .map(({ payload }) => (payload as { runId: string }).runId)

/** As if cards were turned on that long ago. */
const lookingSince = (at: Date) =>
    exec(
        "INSERT INTO instance_setting (key, value, updated_at) VALUES ('run_cards_since', ?, ?)",
        String(at.getTime()),
        at.toISOString()
    )

const unseen = () => rows('SELECT id FROM run WHERE card_version < version').map(({ id }) => id)

async function reject(runId: string) {
    const app = appFor({ runDecisions: { store, clock, ids, log: { error: () => {} } } })

    expect(await answer(post(app, approver, `/${runId}/reject`, { comment: 'No' }))).toMatchObject({
        http: 200
    })
}

describe('the scan for run cards', () => {
    it('tells nothing that happened before its first look', async () => {
        const first = await waiting()
        await reject(first)
        await waiting()

        await tick()

        expect(await queued()).toEqual([])
        expect(unseen()).toEqual([])
    })

    it('tells each change made after that, once', async () => {
        lookingSince(ago(HOUR))
        const runId = await waiting()

        await tick()
        await tick()
        expect(await queued()).toEqual([runId])

        await reject(runId)
        await tick()
        expect(await queued()).toEqual([runId, runId])
    })

    it('marks news over a day old without telling it', async () => {
        lookingSince(ago(72 * HOUR))
        const runId = await waiting()
        exec('UPDATE run SET updated_at = ? WHERE id = ?', ago(25 * HOUR).toISOString(), runId)

        await tick()

        expect(await queued()).toEqual([])
        expect(unseen()).toEqual([])
    })

    it('queues a change once when two servers look at once', async () => {
        lookingSince(ago(HOUR))
        const runId = await waiting()

        await Promise.all([tick(), tick()])

        expect(await queued()).toEqual([runId])
    })

    it('queues again for a change made while it looked', async () => {
        lookingSince(ago(HOUR))
        const runId = await waiting()
        const changing = {
            ...store,
            async listDueRunCards(query: Parameters<typeof store.listDueRunCards>[0]) {
                const found = await store.listDueRunCards(query)
                exec('UPDATE run SET version = version + 1 WHERE id = ?', runId)
                return found
            }
        }

        await tick(runCardScan({ store: changing, ids }))
        await tick()

        expect(await queued()).toEqual([runId, runId])
    })

    /** Two runs with news, the second’s the newer. */
    async function two() {
        lookingSince(ago(HOUR))
        const older = await waiting()
        await reject(older)
        const newer = await waiting()
        exec('UPDATE run SET finished_at = ? WHERE id = ?', ago(60_000).toISOString(), older)

        return { older, newer }
    }

    it('goes on to the next page at once, the newest news first', async () => {
        const { older, newer } = await two()

        await tick(scan(1))

        expect(await queued()).toEqual([newer, older])
        expect(unseen()).toEqual([])
    })

    it('leaves the rest to its next turn once it has run long enough', async () => {
        const { older, newer } = await two()
        let time = 0
        const task = runCardScan({ store, ids, batch: 1, elapsedMs: () => (time += 1200) })

        await tick(task)
        expect(await queued()).toEqual([newer])

        await tick(task)
        expect(await queued()).toEqual([newer, older])
    })

    it('marks the others where one cannot be marked, and says so', async () => {
        const { older, newer } = await two()
        const failing = {
            ...store,
            async markRunCard(...args: Parameters<typeof store.markRunCard>) {
                if (args[0].runId === newer) throw new Error('database is locked')
                return store.markRunCard(...args)
            }
        }

        await expect(tick(runCardScan({ store: failing, ids, batch: 1 }))).rejects.toThrow('locked')

        expect(await queued()).toEqual([older])
        expect(unseen()).toEqual([newer])
    })

    it('has its jobs taken after every other job that is due', async () => {
        const { newer } = await two()
        await tick()
        const other = ids.next()
        const later = new Date(clock.now().getTime() + 60_000)
        await store.enqueue({ id: other, orgId, type: 'notify.card', payload: { newer }, runAt: later })

        const [first] = await store.claimJobs('w', 1, later, [RUN_CARD_JOB, 'notify.card'])

        expect(first?.id).toBe(other)
    })
})
