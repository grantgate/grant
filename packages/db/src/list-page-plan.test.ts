// SPDX-License-Identifier: Apache-2.0
// How much Postgres reads to give one page of a list. A page costs its own rows only while the query is
// ordered as the index is, and the cursor is a bound of the index, not a test of each row on the way.

import { sql } from 'drizzle-orm'
import { Pool, type QueryConfig } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { clock, type Harness, harnesses, ids } from './harness.fixtures.ts'
import type { PgDb } from './pg-store.ts'
import type { Store } from './store.ts'

const postgres = harnesses.find(([dialect]) => dialect === 'postgres')?.[1]

/** A node of a plan as `EXPLAIN (ANALYZE, FORMAT JSON)` gives it. */
interface PlanNode {
    'Relation Name'?: string
    'Index Name'?: string
    'Actual Rows'?: number
    'Rows Removed by Filter'?: number
    Plans?: PlanNode[]
}

/** How many rows a page takes, and how many of each list there are. */
const PAGE = 10
const MANY = 2000

describe.runIf(postgres)('the rows Postgres reads for one page of a list', () => {
    let harness: Harness
    let store: Store
    const orgId = ids.next()
    const projectId = ids.next()
    let releaseId: string

    const execute = (statement: ReturnType<typeof sql>) => (store.authDatabase.db as PgDb).execute(statement)
    const pool = () => (store.authDatabase.db as PgDb & { $client: Pool }).$client

    /** A release of a project, and `MANY` releases, runs and tokens of it, each a second older than the last. */
    async function fill(project: string, slug: string) {
        const now = clock.now().toISOString()
        await store.createProject({ id: project, orgId, slug, name: slug, now: clock.now() })
        const release = ids.next()
        await execute(sql`INSERT INTO release
            (id, org_id, project_id, release_type_id, tag, version, version_sort, status, source, revision,
             config_revision_id, announced_by, created_at, updated_at)
            VALUES (${release}, ${orgId}, ${project}, 'app', 'v0', '{"raw":"1.0.0"}', 'a', 'ready', 'api', 1,
                    ${ids.next()}, 'token:t', ${now}, ${now})`)
        await execute(sql`INSERT INTO release
            SELECT (jsonb_populate_record(release, jsonb_build_object('id', gen_random_uuid(), 'tag', 'v' || n,
                'created_at', release.created_at - n * interval '1 second'))).*
            FROM release, generate_series(1, ${MANY}::int) AS n WHERE release.id = ${release}`)
        const run = ids.next()
        await store.createRun({
            id: run,
            orgId,
            projectId: project,
            releaseId: release,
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
        // Sent, so each has a token its provider reports with.
        await execute(sql`INSERT INTO run
            SELECT (jsonb_populate_record(run, jsonb_build_object('id', gen_random_uuid(), 'number', 1 + n,
                'status', 'succeeded', 'callback_token_hash', 'h',
                'created_at', run.created_at - n * interval '1 second'))).*
            FROM run, generate_series(1, ${MANY}::int) AS n WHERE run.id = ${run}`)
        const token = ids.next()
        await execute(sql`INSERT INTO api_token
            (id, org_id, kind, project_id, name, prefix, last4, token_hash, scopes, expires_at, created_at)
            VALUES (${token}, ${orgId}, 'ci', ${project}, 'ci', 'grt', 'abcd', ${token}, '[]', '2099-01-01',
                    ${now})`)
        await execute(sql`INSERT INTO api_token
            SELECT (jsonb_populate_record(api_token, jsonb_build_object('id', gen_random_uuid(),
                'token_hash', gen_random_uuid(),
                'created_at', api_token.created_at - n * interval '1 second'))).*
            FROM api_token, generate_series(1, ${MANY}::int) AS n WHERE api_token.id = ${token}`)

        return release
    }

    /**
     * An audit event of the organization, and MANY more a second older: half in the project and by the
     * auditor, half in another project and by someone else. All but every tenth are sealed.
     */
    async function fillAudit(project: string, otherProject: string) {
        const seed = ids.next()
        await execute(sql`INSERT INTO audit_event
            (id, org_id, occurred_at, actor_type, actor_id, action, subject_type, subject_id, project_id)
            VALUES (${seed}, ${orgId}, ${clock.now().toISOString()}, 'user', 'user:auditor', 'run.created',
                    'run', ${project}, ${project})`)
        await execute(sql`INSERT INTO audit_event
            SELECT (jsonb_populate_record(audit_event, jsonb_build_object(
                'id', gen_random_uuid(),
                'occurred_at', audit_event.occurred_at - n * interval '1 second',
                'actor_id', CASE WHEN n % 2 = 0 THEN 'user:auditor' ELSE 'user:alex' END,
                'project_id', CASE WHEN n % 2 = 0 THEN ${project}::uuid ELSE ${otherProject}::uuid END,
                'action', CASE WHEN n % 2 = 0 THEN 'run.finished' ELSE 'run.created' END
            ) || CASE WHEN n % 10 = 0 THEN '{}'::jsonb ELSE jsonb_build_object(
                'seq', n, 'prev_hash', '00', 'hash', 'ab', 'sealed_at', audit_event.occurred_at
            ) END)).*
            FROM audit_event, generate_series(1, ${MANY}::int) AS n
            WHERE audit_event.id = ${seed}`)
    }

    beforeAll(async () => {
        harness = (postgres as () => Harness)()
        store = await harness.open()
        await execute(sql`INSERT INTO auth_organization (id, name, slug, created_at)
            VALUES (${orgId}, 'Acme', ${orgId}, ${clock.now().toISOString()})`)
        releaseId = await fill(projectId, 'web')
        // Another project beside it, so that reading a whole table is not the cheap way to one.
        await fill(ids.next(), 'api')
        await fillAudit(projectId, ids.next())
        await execute(sql`ANALYZE`)
    })
    afterAll(async () => {
        try {
            await store?.close()
        } finally {
            await harness?.dispose()
        }
    })

    /** The reads of `table` by a plan as `EXPLAIN (ANALYZE, FORMAT JSON)` gives it. */
    function tableReads(table: string, plan: PlanNode) {
        const reads = (node: PlanNode): PlanNode[] => [
            ...(node['Relation Name'] === table ? [node] : []),
            ...(node.Plans ?? []).flatMap(reads)
        ]

        return reads(plan).map((node) => ({
            index: node['Index Name'],
            rows: (node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)
        }))
    }

    /** The reads of `table` by a statement of the test itself, as Postgres runs it. */
    async function planReads(table: string, text: string, values: unknown[]) {
        const { rows } = await pool().query(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, values)
        const plan = (rows[0] as { 'QUERY PLAN': [{ Plan: PlanNode }] })['QUERY PLAN'][0].Plan

        return tableReads(table, plan)
    }

    /** The reads of `table` by the statement that `read` sends for it, as Postgres runs it. */
    async function readsOf(table: string, read: () => Promise<unknown[]>, answered = PAGE) {
        // What the store sends is what is explained.
        const sent = vi.spyOn(Pool.prototype, 'query')
        expect(await read()).toHaveLength(answered)
        const calls = sent.mock.calls as unknown as [QueryConfig, unknown[]][]
        const [query, values] = calls.find(([each]) => each.text?.includes(`from "${table}"`)) ?? []
        sent.mockRestore()

        return planReads(table, query?.text as string, values ?? [])
    }

    /** The row this far down a list, as the position a page starts after. */
    async function position(table: string, column: string, value: string, down: number) {
        const { rows } = await pool().query(
            `SELECT created_at, id FROM ${table} WHERE ${column} = $1
             ORDER BY created_at DESC, id DESC OFFSET $2 LIMIT 1`,
            [value, down]
        )
        const [row] = rows as { created_at: Date; id: string }[]

        return { createdAt: row?.created_at as Date, id: row?.id as string }
    }

    /** One page and the little more that an index scan reads before it stops. */
    const onePage = (index: string) => [{ index, rows: expect.toSatisfy((rows: number) => rows < 2 * PAGE) }]

    type After = { createdAt: Date; id: string } | undefined

    /** Part of the runs of `fill`, a second apart: those from 1,800 seconds old to 1,000. */
    const span = () => {
        const ago = (seconds: number) => new Date(clock.now().getTime() - seconds * 1000)
        return { since: ago(MANY * 0.9), until: ago(MANY * 0.5) }
    }

    it.each([
        {
            list: 'the runs of a project',
            table: 'run',
            column: 'project_id',
            of: () => projectId,
            index: 'run_project_recent',
            read: (after: After) =>
                store.listRuns({ orgId }, { projectId, limit: PAGE, ...(after && { after }) })
        },
        {
            list: 'the runs of a project in a span of time',
            table: 'run',
            column: 'project_id',
            of: () => projectId,
            index: 'run_project_recent',
            read: (after: After) =>
                store.listRuns({ orgId }, { projectId, ...span(), limit: PAGE, ...(after && { after }) })
        },
        {
            list: 'the runs of a release',
            table: 'run',
            column: 'release_id',
            of: () => releaseId,
            index: 'run_release',
            read: (after: After) =>
                store.listRuns({ orgId }, { projectId, releaseId, limit: PAGE, ...(after && { after }) })
        },
        {
            list: 'the releases of a project',
            table: 'release',
            column: 'project_id',
            of: () => projectId,
            index: 'release_recent',
            read: (after: After) =>
                store.listReleases({ orgId }, { projectId, limit: PAGE, ...(after && { after }) })
        },
        {
            list: 'the tokens of an organization',
            table: 'api_token',
            column: 'org_id',
            of: () => orgId,
            index: 'api_token_org_recent',
            read: (after: After) =>
                store.listApiTokens({ orgId }, { since: clock.now(), limit: PAGE, ...(after && { after }) })
        },
        {
            list: 'the tokens of a project',
            table: 'api_token',
            column: 'project_id',
            of: () => projectId,
            index: 'api_token_project_recent',
            read: (after: After) =>
                store.listApiTokens(
                    { orgId },
                    { projectId, since: clock.now(), limit: PAGE, ...(after && { after }) }
                )
        }
    ])('$list: the first page and a later one come off `$index`', async (list) => {
        const after = await position(list.table, list.column, list.of(), MANY * 0.75)

        expect(await readsOf(list.table, () => list.read(undefined))).toEqual(onePage(list.index))
        expect(await readsOf(list.table, () => list.read(after))).toEqual(onePage(list.index))
    })

    it('who asked for a project’s newest runs: only those runs are read, off `run_project_recent`', async () => {
        const read = async () =>
            (await store.listRequesters({ orgId }, projectId, { look: PAGE, limit: 5 })).actorIds

        // One person asked for every run here.
        expect(await readsOf('run', read, 1)).toEqual(onePage('run_project_recent'))
    })

    it('the latest releases of the rule tester: only those come off `release_recent`', async () => {
        const query = { projectId, releaseTypeIds: ['app'], limit: PAGE }

        expect(await readsOf('release', () => store.listLatestReleases({ orgId }, query))).toEqual(
            onePage('release_recent')
        )
    })

    it('the runs that go on: only those are read', async () => {
        // One queued run in each of the two projects, among all the others. A bitmap scan names no index.
        expect(await readsOf('run', () => store.listActiveRuns({ orgId }, PAGE), 2)).toMatchObject([
            { rows: 2 }
        ])
    })

    it('a person’s failed runs come off `run_failed_by`, not out of the history', async () => {
        await execute(sql`UPDATE run SET status = 'failed', finished_at = created_at, actor_id = 'user:failing'
            WHERE id IN (SELECT id FROM run WHERE project_id = ${projectId} ORDER BY created_at DESC LIMIT 3)`)
        await execute(sql`ANALYZE run`)
        const bounds = { since: new Date(0), createdSince: new Date(0), limit: PAGE }

        expect(
            await readsOf('run', () => store.listFailedRunsBy({ orgId }, 'user:failing', bounds), 3)
        ).toEqual(onePage('run_failed_by'))
    })

    it('what is in an environment: its last success and its newest run come off their indexes', async () => {
        await execute(sql`UPDATE run SET finished_at = created_at WHERE status = 'succeeded'`)
        await execute(sql`ANALYZE run`)
        const places = [{ projectId, environmentId: 'prod' }]

        expect(await readsOf('run', () => store.listPlaceRuns({ orgId }, places), 1)).toEqual([
            ...onePage('run_succeeded'),
            ...onePage('run_place_recent')
        ])
    })

    it('the runs of a release that may report: the newest few come off `run_release`', async () => {
        expect(await readsOf('run', () => store.listReportableRuns({ orgId }, releaseId, PAGE))).toEqual(
            onePage('run_release')
        )
    })

    /** A page of the audit log read straight from the table, the way a reader will: newest first. */
    const auditReads = (text: string, values: unknown[]) => planReads('audit_event', text, values)

    it('the newest audit events of each list, and those to seal, come off their indexes', async () => {
        expect(
            await auditReads(
                'select id from "audit_event" where org_id = $1 order by occurred_at desc, id desc limit $2',
                [orgId, PAGE]
            )
        ).toEqual(onePage('audit_event_recent'))
        expect(
            await auditReads(
                'select id from "audit_event" where org_id = $1 and project_id = $2 order by occurred_at desc, id desc limit $3',
                [orgId, projectId, PAGE]
            )
        ).toEqual(onePage('audit_event_project'))
        expect(
            await auditReads(
                'select id from "audit_event" where org_id = $1 and actor_id = $2 order by occurred_at desc, id desc limit $3',
                [orgId, 'user:auditor', PAGE]
            )
        ).toEqual(onePage('audit_event_actor'))
        expect(
            await auditReads(
                'select id from "audit_event" where org_id = $1 and action = $2 order by occurred_at desc, id desc limit $3',
                [orgId, 'run.finished', PAGE]
            )
        ).toEqual(onePage('audit_event_action'))
        // The sealer goes from the oldest on.
        expect(
            await auditReads(
                'select id from "audit_event" where org_id = $1 and hash is null order by occurred_at, id limit $2',
                [orgId, PAGE]
            )
        ).toEqual(onePage('audit_event_unsealed'))
    })
})
