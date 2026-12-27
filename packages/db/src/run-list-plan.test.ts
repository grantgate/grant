// SPDX-License-Identifier: Apache-2.0
// Which indexes a release's runs are read by. SQLite has no statistics here, as Grant gathers none.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { sql } from 'drizzle-orm'
import { Pool, type QueryConfig } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import { openSqlite } from './open.ts'
import type { PgDb } from './pg-store.ts'
import type { RunListQuery } from './run-reads.ts'
import type { Store } from './store.ts'

/** An id that nothing has: the plan is what is asked for, and no row. */
const ID = '0193d1f2-0000-7000-8000-000000000001'

describe('the indexes a release’s runs are read by, on SQLite', () => {
    let dir: string
    let store: ReturnType<typeof openSqlite>

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'grant-plan-'))
        store = openSqlite(join(dir, 'grant.db'))
    })
    afterEach(async () => {
        await store.close()
        rmSync(dir, { recursive: true, force: true })
    })

    /** The two indexes a list with a project and a release could be read by. */
    const RIVALS = ['run_release', 'run_project_recent']

    /** As a later migration that rebuilds the table might leave them. */
    function remake(order: readonly string[]) {
        const db = new Database(join(dir, 'grant.db'))
        const made = db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').pluck()
        const statements = order.map((name) => made.get(name) as string)
        for (const name of order) db.exec(`DROP INDEX ${name}`)
        for (const statement of statements) db.exec(statement)
        db.close()
    }

    /** How SQLite would run each statement that reads runs while `read` does. */
    async function plansOf(read: () => Promise<unknown>) {
        const prepare = vi.spyOn(Database.prototype, 'prepare')
        await read()
        const statements = prepare.mock.calls
            .map(([sql]) => sql)
            .filter((sql) => /(from|cross join)\s+"?run\b/i.test(sql))
        prepare.mockRestore()
        if (statements.length === 0) throw new Error('no run was read')
        const db = new Database(join(dir, 'grant.db'), { readonly: true })
        const plans = statements.map((statement) => {
            const values = Array.from({ length: statement.split('?').length - 1 }, () => '[]')
            const rows = db.prepare(`EXPLAIN QUERY PLAN ${statement}`).all(...values) as { detail: string }[]

            return rows.map(({ detail }) => detail).join('; ')
        })
        db.close()

        return plans
    }

    const planOf = async (query: Partial<RunListQuery> & { projectId: string }) =>
        (await plansOf(() => store.listRuns({ orgId: ID }, { limit: 50, ...query } as RunListQuery)))[0]

    it('is `run_reconcile` for the runs that go on', async () => {
        const [plan] = await plansOf(() => store.listActiveRuns({ orgId: ID }, 50))

        expect(plan).toContain('run_reconcile')
    })

    it('reads the waiting runs off their own index, and one actor’s unfinished off that of the unfinished', async () => {
        const [waiting] = await plansOf(() => store.listWaitingRuns({ orgId: ID }, 50))
        const which = { actorId: 'user:x', oldestFirst: true }
        const [own] = await plansOf(() => store.listActiveRuns({ orgId: ID }, 50, which))

        expect(waiting).toContain('SEARCH run USING INDEX run_approval_deadline')
        expect(own).toContain('SCAN run USING INDEX run_reconcile')
    })

    it('reads only each project’s recent runs for a person’s failed ones', async () => {
        const bounds = { since: new Date(0), createdSince: new Date(0), limit: 50 }
        const [plan] = await plansOf(() => store.listFailedRunsBy({ orgId: ID }, 'user:x', bounds))

        expect(plan).toContain('SEARCH run USING INDEX run_project_recent (project_id=? AND created_at>?)')
    })

    it('reads a project’s runs once for the matrix, however many of its places never had one', async () => {
        const places = ['dev', 'staging', 'prod'].map((environmentId) => ({ projectId: ID, environmentId }))
        const plans = await plansOf(() => store.listPlaceRuns({ orgId: ID }, places))

        // A finding and not a wish: no index leads with the environment, so every run of the project is read.
        // One statement does it for all its places: there is nothing to pick up, as it found nothing.
        expect(plans).toHaveLength(1)
        expect(plans[0]).toMatch(/SEARCH run USING INDEX run_project_\w+ \(project_id=\?\)/)
    })

    it.each([
        ['as migrated', []],
        ['the release’s made first', RIVALS],
        ['the project’s made first', [...RIVALS].reverse()]
    ])('is the release’s, with the two indexes %s', async (_, order) => {
        remake(order)
        const release = { projectId: ID, releaseId: ID }

        for (const query of [
            release,
            { ...release, statuses: ['queued'] as const },
            { ...release, after: { createdAt: new Date(0), id: ID } }
        ]) {
            expect(await planOf(query)).toContain('USING INDEX run_release (release_id=?')
        }
        expect(await planOf({ projectId: release.projectId })).toContain('USING INDEX run_project_recent (')
    })

    it('bounds the scan of a project’s runs by the times asked for, and by one of them alone', async () => {
        const [since, until] = [new Date(0), new Date(2)]
        const bounded = 'USING INDEX run_project_recent (project_id=? AND created_at>? AND created_at<?)'

        for (const after of [undefined, { createdAt: new Date(1), id: ID }]) {
            const query = { projectId: ID, since, until, ...(after && { after }) }
            expect(await planOf(query)).toContain(bounded)
        }
        // Two upper bounds: SQLite would start at the one written first, and test the other row by row.
        const prepare = vi.spyOn(Database.prototype, 'prepare')
        const after = { createdAt: new Date(1), id: ID }
        await store.listRuns({ orgId: ID }, { projectId: ID, until, after, limit: 50 })
        const sent = prepare.mock.calls.map(([text]) => text).find((text) => /from\s+"?run\b/i.test(text))
        prepare.mockRestore()
        expect(sent?.match(/run\.created_at <=? \?/g)).toEqual(['run.created_at <= ?', 'run.created_at < ?'])
    })

    it('reads who asked for a project’s newest runs off the index that has them newest first', async () => {
        const [plan] = await plansOf(() => store.listRequesters({ orgId: ID }, ID, { look: 1000, limit: 50 }))

        expect(plan).toContain('USING INDEX run_project_recent (project_id=?)')
        expect(plan).not.toContain('TEMP B-TREE FOR ORDER BY')
    })

    it.each([
        ['as migrated', []],
        ['the project’s made last', ['run_one_active_per_lock', 'run_env_active', ...RIVALS]]
    ])('walks no project’s history for what holds its targets back, %s', async (_, order) => {
        remake(order)
        const target = { actionId: 'ship', environmentId: 'prod', envExclusive: false }
        const [holders, runs] = await plansOf(() =>
            store.findReleaseHolds({
                orgId: ID,
                projectId: ID,
                releaseId: ID,
                releaseRevision: 1,
                now: new Date(0),
                targets: [{ ...target, lockKey: 'l', envKey: 'e', rerun: 'after_failure' }]
            })
        )

        expect(holders).toContain('USING INDEX run_one_active_per_lock (lock_key=?')
        expect(holders).toContain('USING INDEX run_env_active (env_key=?')
        expect(holders).not.toContain('run_project')
        expect(runs).toMatch(/USING INDEX run_release(_action_number)? \(release_id=\?/)
    })

    // Only in the order of this index does a read of a release's newest runs stop after a few of them.
    const BY_RELEASE = ['run_release', 'run_release_action_number']

    it.each([
        ['as migrated', []],
        ['the other made first', [...BY_RELEASE].reverse()],
        ['the other made last', BY_RELEASE]
    ])(
        'reads where releases ran off `run_release`, a few runs of each, with its index %s',
        async (_, order) => {
            remake(order)
            const [plan] = await plansOf(() => store.listNewestRuns({ orgId: ID }, ID, [ID], 100))

            expect(plan).toContain('SEARCH release USING INDEX sqlite_autoindex_release_1 (id=?)')
            expect(plan).toContain('SEARCH newest USING INDEX run_release (release_id=?)')
            expect(plan).not.toContain('run_project')
            expect(plan).not.toMatch(/SCAN run\b/)
        }
    )

    it('walks one project’s runs for what succeeded last in its environments', async () => {
        const [plan] = await plansOf(() => store.findLastSucceeded({ orgId: ID }, ID, ['prod', 'staging']))

        // No index leads with what is asked for: every run of the project is looked at.
        expect(plan).toMatch(/SEARCH run USING INDEX run_project_(number|recent) \(project_id=\?\)/)
    })
})

const postgres = harnesses.find(([dialect]) => dialect === 'postgres')?.[1]

/** A node of a plan as `EXPLAIN (FORMAT JSON)` gives it. */
interface PlanNode {
    'Relation Name'?: string
    'Index Name'?: string
    'Actual Rows'?: number
    Plans?: PlanNode[]
}

describe.runIf(postgres)('the index a release’s newest runs are read by, on Postgres', () => {
    let harness: Harness
    let store: Store

    beforeAll(async () => {
        harness = (postgres as () => Harness)()
        store = await harness.open()
    })
    afterAll(async () => {
        try {
            await store?.close()
        } finally {
            await harness?.dispose()
        }
    })

    const execute = (statement: ReturnType<typeof sql>) => (store.authDatabase.db as PgDb).execute(statement)

    /** A release of the project with this many runs, a second apart. */
    async function releaseWithRuns(orgId: string, projectId: string, count: number, nth: number) {
        const releaseId = ids.next()
        const now = clock.now().toISOString()
        await execute(sql`INSERT INTO release
            (id, org_id, project_id, release_type_id, tag, version, version_sort, status, source, revision,
             config_revision_id, announced_by, created_at, updated_at)
            VALUES (${releaseId}, ${orgId}, ${projectId}, 'app', ${`v${nth}`}, '{"raw":"1.0.0"}', 'a', 'ready',
                    'api', 1, ${ids.next()}, 'token:t', ${now}, ${now})`)
        const first = ids.next()
        await store.createRun({
            id: first,
            orgId,
            projectId,
            releaseId,
            actionId: 'ship',
            environmentId: 'prod',
            status: 'queued',
            actorId: 'user:alex',
            source: 'web',
            lockKey: null,
            envKey: null,
            envExclusive: false,
            now: clock.now()
        })
        await execute(sql`INSERT INTO run
            SELECT (jsonb_populate_record(run, jsonb_build_object('id', gen_random_uuid(),
                'number', ${nth * 10_000}::int + n, 'created_at', run.created_at + n * interval '1 second'))).*
            FROM run, generate_series(1, ${count - 1}::int) AS n WHERE run.id = ${first}`)

        return releaseId
    }

    it('reads a few runs of each release off `run_release`, however many it has', async () => {
        const orgId = ids.next()
        const projectId = ids.next()
        await execute(sql`INSERT INTO auth_organization (id, name, slug, created_at)
            VALUES (${orgId}, 'Acme', ${orgId}, ${clock.now().toISOString()})`)
        await store.createProject({ id: projectId, orgId, slug: 'web', name: 'Web', now: clock.now() })
        const releases = [
            await releaseWithRuns(orgId, projectId, 600, 1),
            await releaseWithRuns(orgId, projectId, 600, 2)
        ]
        await execute(sql`ANALYZE run`)

        // What the store sends is what is explained.
        const sent = vi.spyOn(Pool.prototype, 'query')
        const found = await store.listNewestRuns({ orgId }, projectId, releases, 3)
        const calls = sent.mock.calls as unknown as [QueryConfig, unknown[]][]
        const [query, values] = calls.find(([each]) => each.text?.includes('lateral')) ?? []
        sent.mockRestore()
        expect(found.map(({ older }) => older)).toEqual([true, true])

        const pool = (store.authDatabase.db as PgDb & { $client: Pool }).$client
        const { rows } = await pool.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${query?.text}`, values)
        const plan = (rows[0] as { 'QUERY PLAN': [{ Plan: PlanNode }] })['QUERY PLAN'][0].Plan
        const reads = (node: PlanNode): PlanNode[] => [
            ...(node['Relation Name'] === 'run' ? [node] : []),
            ...(node.Plans ?? []).flatMap(reads)
        ]

        expect(reads(plan)).toMatchObject([{ 'Index Name': 'run_release' }])
        // Rows of one release at a time: a sort of all 600 would have read every one of them.
        expect(reads(plan)[0]?.['Actual Rows']).toBeLessThan(20)
    })
})
