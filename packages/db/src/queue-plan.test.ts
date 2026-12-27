// SPDX-License-Identifier: Apache-2.0
// What Postgres reads to claim jobs, to find what succeeded last and to list the runs that wait, however much
// else the tables hold; and what a claim passes over while another holds it.

import { sql } from 'drizzle-orm'
import { Client, type Pool, type QueryConfig } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import type { PgDb } from './pg-store.ts'
import type { Store } from './store.ts'

const postgres = harnesses.find(([dialect]) => dialect === 'postgres')?.[1]

/** A node of a plan as `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` gives it. */
interface PlanNode {
    'Node Type': string
    'Relation Name'?: string
    'Index Name'?: string
    'Actual Rows'?: number
    'Actual Loops'?: number
    'Rows Removed by Filter'?: number
    'Shared Hit Blocks'?: number
    'Shared Read Blocks'?: number
    Plans?: PlanNode[]
}

describe.runIf(postgres)('what Postgres reads of jobs and runs', () => {
    let harness: Harness
    let store: Store
    const orgId = ids.next()
    const projectId = ids.next()

    const execute = (statement: ReturnType<typeof sql>) => (store.authDatabase.db as PgDb).execute(statement)
    const pool = () => (store.authDatabase.db as PgDb & { $client: Pool }).$client
    const at = (seconds: number) => new Date(clock.now().getTime() + seconds * 1000).toISOString()

    /** `count` jobs alike, each due a moment before the next. */
    const jobs = (count: number, type: string, status: string, priority: number, due: number) =>
        execute(sql`INSERT INTO job (id, type, payload, status, priority, run_at, locked_by, locked_until,
                created_at, updated_at)
            SELECT gen_random_uuid(), ${type}, '{}', ${status}, ${priority}::int,
                ${at(due)}::timestamptz + n * interval '1 millisecond',
                CASE WHEN ${status} = 'running' THEN 'gone' END,
                CASE WHEN ${status} = 'running' THEN ${at(due)}::timestamptz END, ${at(0)}, ${at(0)}
            FROM generate_series(1, ${count}::int) AS n`)

    /** A project's runs over three places, each a second older than the last, every twentieth waiting. */
    async function runs(org: string, project: string, slug: string) {
        await store.createProject({ id: project, orgId: org, slug, name: slug, now: clock.now() })
        const first = ids.next()
        await store.createRun({
            id: first,
            orgId: org,
            projectId: project,
            releaseId: ids.next(),
            actionId: 'ship',
            environmentId: 'staging',
            status: 'queued',
            actorId: 'user:alex',
            source: 'web',
            lockKey: null,
            envKey: null,
            envExclusive: false,
            now: clock.now()
        })
        await execute(sql`INSERT INTO run
            SELECT (jsonb_populate_record(run, jsonb_build_object('id', gen_random_uuid(), 'number', 1 + n,
                'environment_id', (ARRAY['staging', 'production', 'qa'])[1 + n % 3],
                'status', CASE WHEN n % 20 = 0 THEN 'awaiting_approval' ELSE 'succeeded' END,
                'expires_at', CASE WHEN n % 20 = 0 THEN '2099-01-01' END,
                'finished_at', CASE WHEN n % 20 > 0 THEN run.created_at - n * interval '1 second' END,
                'created_at', run.created_at - n * interval '1 second'))).*
            FROM run, generate_series(1, 4000) AS n WHERE run.id = ${first}`)
    }

    beforeAll(async () => {
        harness = (postgres as () => Harness)()
        store = await harness.open()
        const other = ids.next()
        for (const org of [orgId, other]) {
            await execute(sql`INSERT INTO auth_organization (id, name, slug, created_at)
                VALUES (${org}, 'Acme', ${org}, ${at(0)})`)
        }
        await runs(orgId, projectId, 'web')
        await runs(orgId, ids.next(), 'api')
        await runs(other, ids.next(), 'web')
        // History, a queue due later at the highest priority, and jobs due now of a type not asked for.
        await jobs(20_000, 'run.dispatch', 'succeeded', 10, -86_400)
        await jobs(20_000, 'run.reconcile', 'pending', 10, 86_400)
        await jobs(5000, 'other.type', 'pending', 10, -3600)
        await jobs(40, 'run.reconcile', 'pending', 0, -60)
        await jobs(40, 'notify.card', 'pending', -1, -60)
        await execute(sql`ANALYZE`)
    })
    afterAll(async () => {
        try {
            await store?.close()
        } finally {
            await harness?.dispose()
        }
    })

    /** What each statement that `read` sends reads of `table`, explained in a transaction that is undone. */
    async function readsOf(table: string, read: () => Promise<unknown>) {
        const sent = vi.spyOn(Client.prototype, 'query')
        await read()
        const calls = sent.mock.calls as unknown as [QueryConfig, unknown[] | undefined][]
        const statements = calls
            .map(([query, values]) => ({ text: query.text, values: values ?? query.values }))
            .filter(({ text }) => new RegExp(`(from|update) "?${table}\\b`, 'i').test(text ?? ''))
        sent.mockRestore()
        const reads = []

        for (const { text, values } of statements) {
            const client = await pool().connect()
            try {
                await client.query('BEGIN')
                const { rows } = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`, values)
                const plan = (rows[0] as { 'QUERY PLAN': [{ Plan: PlanNode }] })['QUERY PLAN'][0].Plan
                const scans = (node: PlanNode): PlanNode[] => [
                    ...(node['Relation Name'] === table && node['Node Type'] !== 'ModifyTable' ? [node] : []),
                    ...(node.Plans ?? []).flatMap(scans)
                ]
                reads.push({
                    rows: scans(plan).reduce(
                        (sum, node) =>
                            sum +
                            ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)) *
                                (node['Actual Loops'] ?? 0),
                        0
                    ),
                    indexes: [...new Set(scans(plan).map((node) => node['Index Name']))],
                    blocks: (plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0)
                })
            } finally {
                await client.query('ROLLBACK')
                client.release()
            }
        }

        return reads
    }

    it('claims a few jobs without reading the history, the later queue or other types', async () => {
        const types = ['run.dispatch', 'run.reconcile', 'notify.card']
        let claimed: string[] = []
        const [sweep, claim] = await readsOf('job', async () => {
            claimed = (await store.claimJobs('w1', 5, clock.now(), types)).map((item) => item.type)
        })

        expect(claimed).toEqual(Array(5).fill('run.reconcile'))
        expect(sweep?.rows).toBeLessThan(5)
        // Five of each queue that has any due are locked, and the five taken are read again to be written.
        expect(claim?.rows).toBeLessThan(25)
        // Walking the 20,000 that are due later, or the 5000 of the other type, would take many times this.
        expect(claim?.blocks).toBeLessThan(120)
    })

    it('claims the same way where no types are given', async () => {
        const [, claim] = await readsOf('job', () => store.claimJobs('w1', 5, clock.now()))

        // Every type that waits is looked up and asked, the other one included: still a few rows of each.
        expect(claim?.rows).toBeLessThan(40)
        expect(claim?.blocks).toBeLessThan(150)
    })

    it('passes over what another claimer holds, of the waiting and of the lapsed', async () => {
        const type = 'held.type'
        const add = (status: string, priority: number) => jobs(1, type, status, priority, -60)
        await add('pending', 10)
        await add('running', 0)
        await add('pending', -1)
        const claim = async () =>
            (await store.claimJobs('w1', 2, clock.now(), [type])).map((item) => item.type)
        const other = await pool().connect()

        try {
            await other.query('BEGIN')
            await other.query(`SELECT id FROM job WHERE type = '${type}' AND priority >= 0 FOR UPDATE`)

            expect(await claim()).toHaveLength(1)
        } finally {
            await other.query('ROLLBACK')
            other.release()
        }
        expect(await claim()).toHaveLength(2)
    })

    it('reads one run of each place for what succeeded there last', async () => {
        const read = (environments: string[]) =>
            readsOf('run', () => store.findLastSucceeded({ orgId }, projectId, environments))

        expect(await read(['staging', 'production', 'qa'])).toMatchObject([
            { rows: 3, indexes: ['run_succeeded'] }
        ])
        expect(await read(['nowhere'])).toMatchObject([{ rows: 0, indexes: ['run_succeeded'] }])
    })

    it('reads one page of the runs that wait in an organization, the first and a later one', async () => {
        const PAGE = 10
        const { rows } = await pool().query(
            `SELECT created_at, id FROM run WHERE org_id = $1 AND status = 'awaiting_approval'
             ORDER BY created_at DESC, id DESC OFFSET 300 LIMIT 1`,
            [orgId]
        )
        const [row] = rows as { created_at: Date; id: string }[]
        const after = { createdAt: row?.created_at as Date, id: row?.id as string }

        for (const page of [{}, { after }]) {
            const query = { statuses: ['awaiting_approval'] as const, limit: PAGE, ...page }
            const [read] = await readsOf('run', () => store.listRuns({ orgId }, query))

            expect(read?.indexes).toEqual(['run_waiting'])
            expect(read?.rows).toBeLessThan(2 * PAGE)
        }
    })
})
