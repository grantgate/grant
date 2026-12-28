// SPDX-License-Identifier: Apache-2.0
// The upgrade that adds run cards' columns, the `change` table and the `external_result` release event, over a
// database that holds rows. SQLite rebuilds `release_event` for the last one, so every row is compared.

import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3'
import { migrate as migrateSqlite } from 'drizzle-orm/better-sqlite3/migrator'
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres'
import { migrate as migratePg } from 'drizzle-orm/node-postgres/migrator'
import { Miniflare } from 'miniflare'
import { Client } from 'pg'
import { describe, expect, it, vi } from 'vitest'
import { ids } from './harness.fixtures.ts'
import { migrationsFolder, openPg, openSqlite } from './open.ts'

const id = (end: string) => `0193f2c4-0000-7000-8000-${end.padStart(12, '0')}`
const ORG = id('a1')
const USER = id('a2')
const PROJECT = id('b1')
const REVISION = id('c1')
const OLD_RELEASE = id('d1')
const NEW_RELEASE = id('d2')
const WAITING = id('e1')
const DONE = id('e2')
const AT = '2026-12-01T00:00:00.000Z'

const release = (releaseId: string, tag: string, status: string, supersededBy: string | null) =>
    `INSERT INTO release (id, org_id, project_id, release_type_id, tag, version, version_sort, commit_sha, url,
        status, source, fields, config_revision_id, authors, announced_by, superseded_by, created_at, updated_at)
    VALUES ('${releaseId}', '${ORG}', '${PROJECT}', 'web', '${tag}', '{"raw":"${tag}"}', 's:${tag}',
        '0123456789abcdef', 'https://example.test/${tag}', '${status}', 'api', '{"image":"web:${tag}"}',
        '${REVISION}', '[{"name":"Sam","commits":2}]', 'system',
        ${supersededBy ? `'${supersededBy}'` : 'NULL'}, '${AT}', '${AT}')`

const releaseEvent = (releaseId: string, type: string) =>
    `INSERT INTO release_event (org_id, release_id, type, payload, actor, created_at)
    VALUES ('${ORG}', '${releaseId}', '${type}', '{"status":"ready"}', 'system', '${AT}')`

const run = (runId: string, number: number, status: string, version: number) =>
    `INSERT INTO run (id, org_id, project_id, number, action_id, release_id, status, actor_id, source,
        config_revision_id, release_revision, inputs, version, created_at, updated_at)
    VALUES ('${runId}', '${ORG}', '${PROJECT}', ${number}, 'ship', '${NEW_RELEASE}', '${status}', 'user:sam',
        'web', '${REVISION}', 1, '{"region":"eu"}', ${version}, '${AT}', '${AT}')`

const card = (cardId: string, key: string) =>
    `INSERT INTO card_message (id, org_id, project_id, channel_id, connection_id, card_key, update_mode,
        release_id, platform_ref, seq, created_at, updated_at)
    VALUES ('${cardId}', '${ORG}', '${PROJECT}', 'chat', '${id('f1')}', '${key}', 'in_place',
        '${NEW_RELEASE}', '{"name":"spaces/A/messages/B"}', 3, '${AT}', '${AT}')`

const job = (jobId: string, status: string, lockedUntil: string | null) =>
    `INSERT INTO job (id, org_id, type, payload, status, priority, run_at, attempts, max_attempts, locked_until,
        created_at, updated_at)
    VALUES ('${jobId}', '${ORG}', 'run.dispatch', '{"runId":"${WAITING}"}', '${status}', 10, '${AT}', 1, 5,
        ${lockedUntil ? `'${lockedUntil}'` : 'NULL'}, '${AT}', '${AT}')`

const session = (sessionId: string, token: string) =>
    `INSERT INTO auth_session (id, token, user_id, expires_at, created_at, updated_at)
    VALUES ('${sessionId}', '${token}', '${USER}', '${AT}', '${AT}', '${AT}')`

/** Rows in every table the upgrade changes, and in those whose rows hang on them. */
const ROWS = [
    `INSERT INTO auth_organization (id, name, slug, created_at) VALUES ('${ORG}', 'Acme', 'acme', '${AT}')`,
    `INSERT INTO auth_user (id, name, email, created_at, updated_at)
        VALUES ('${USER}', 'Sam', 'sam@acme.test', '${AT}', '${AT}')`,
    session(id('a3'), 'one'),
    `INSERT INTO project (id, org_id, slug, name, created_at, updated_at)
        VALUES ('${PROJECT}', '${ORG}', 'web', 'Web', '${AT}', '${AT}')`,
    release(NEW_RELEASE, 'v2.0.0', 'ready', null),
    release(OLD_RELEASE, 'v1.0.0', 'superseded', NEW_RELEASE),
    releaseEvent(OLD_RELEASE, 'announced'),
    releaseEvent(NEW_RELEASE, 'announced'),
    releaseEvent(OLD_RELEASE, 'superseded'),
    releaseEvent(NEW_RELEASE, 'fields_updated'),
    releaseEvent(NEW_RELEASE, 'enriched'),
    // A gap, so that renumbering would show, and the newest one gone, for what that does to the counter.
    `DELETE FROM release_event WHERE type IN ('superseded', 'enriched')`,
    run(WAITING, 1, 'awaiting_approval', 1),
    run(DONE, 2, 'succeeded', 7),
    `INSERT INTO run_event (org_id, run_id, type, to_status, actor, created_at)
        VALUES ('${ORG}', '${WAITING}', 'status_changed', 'awaiting_approval', 'system', '${AT}')`,
    `INSERT INTO run_event (org_id, run_id, type, to_status, actor, created_at)
        VALUES ('${ORG}', '${DONE}', 'status_changed', 'succeeded', 'system', '${AT}')`,
    `INSERT INTO approval (id, org_id, subject_type, subject_id, decision, approver_id, source, created_at)
        VALUES ('${id('f2')}', '${ORG}', 'run', '${WAITING}', 'approved', '${id('f3')}', 'web', '${AT}')`,
    card(id('f4'), `release:${NEW_RELEASE}`),
    card(id('f5'), `release:${OLD_RELEASE}`),
    job(id('f7'), 'pending', null),
    job(id('f8'), 'running', AT),
    job(id('f9'), 'succeeded', null)
]

/** Postgres's indexes for claiming jobs and for the lists of runs, as it describes them. */
const PG_INDEXES = [
    `CREATE INDEX job_due ON public.job USING btree (type, priority DESC NULLS LAST, run_at) WHERE (status = 'pending'::text)`,
    `CREATE INDEX job_lapsing ON public.job USING btree (locked_until) WHERE (status = 'running'::text)`,
    `CREATE INDEX job_spent ON public.job USING btree (type) WHERE ((attempts >= max_attempts) AND (status = ANY (ARRAY['pending'::text, 'running'::text])))`,
    `CREATE INDEX run_succeeded ON public.run USING btree (project_id, environment_id, finished_at, number) WHERE ((status = 'succeeded'::text) AND (finished_at IS NOT NULL))`,
    `CREATE INDEX run_waiting ON public.run USING btree (org_id, created_at DESC NULLS LAST) WHERE ((status = 'awaiting_approval'::text) AND (expires_at IS NOT NULL))`
]

type Dialect = 'sqlite' | 'pg'
type Row = Record<string, unknown>

const folders = (dialect: Dialect) => readdirSync(migrationsFolder(dialect)).sort()

const statementsOf = (dialect: Dialect, name: string) =>
    readFileSync(join(migrationsFolder(dialect), name, 'migration.sql'), 'utf8')
        .split('--> statement-breakpoint')
        .map((statement) => statement.trim())
        .filter(Boolean)

const createsChange = (dialect: Dialect) =>
    dialect === 'sqlite' ? 'CREATE TABLE `change`' : 'CREATE TABLE "change"'

/** The migrations before the one that holds `marker`, and that one with whatever follows it. */
function split(dialect: Dialect, marker = createsChange(dialect)) {
    const all = folders(dialect)
    const upgrade = all.findIndex((name) =>
        statementsOf(dialect, name).some((statement) => statement.includes(marker))
    )
    if (upgrade < 0) throw new Error(`Missing ${dialect} migration with ${marker}`)

    return { before: all.slice(0, upgrade), rest: all.slice(upgrade) }
}

/** A folder with the older migrations only, for drizzle's migrator to apply as a server of that age did. */
function olderFolder(dialect: Dialect, dir: string, marker?: string) {
    const target = join(dir, 'older')

    for (const name of split(dialect, marker).before) {
        cpSync(join(migrationsFolder(dialect), name), join(target, name), { recursive: true })
    }

    return target
}

const TABLES = [
    'release',
    'release_event',
    'run',
    'run_event',
    'approval',
    'card_message',
    'job',
    'project',
    'auth_user',
    'auth_session'
]

/** Every row of every table, by the columns it had before the upgrade. */
async function dump(query: (statement: string) => Promise<Row[]>, columns?: Map<string, string[]>) {
    const rows: Record<string, Row[]> = {}
    const read = new Map<string, string[]>()

    for (const table of TABLES) {
        const all = await query(`SELECT * FROM ${table} ORDER BY id`)
        const names = columns?.get(table) ?? Object.keys(all[0] ?? {})

        expect(all.length, table).toBeGreaterThan(0)
        read.set(table, names)
        rows[table] = all.map((row) => Object.fromEntries(names.map((name) => [name, row[name]])))
    }

    return { rows, columns: read }
}

/** What the upgrade gives the rows that were there, the same on every database. */
async function expectFilledIn(query: (statement: string) => Promise<Row[]>) {
    expect(await query('SELECT id, card_version, release_snapshot FROM run ORDER BY id')).toEqual([
        { id: WAITING, card_version: 1, release_snapshot: null },
        { id: DONE, card_version: 7, release_snapshot: null }
    ])
    expect(await query('SELECT DISTINCT run_id, render_hash, refused_hash FROM card_message')).toEqual([
        { run_id: null, render_hash: null, refused_hash: null }
    ])
    expect(await query('SELECT DISTINCT build_url FROM release')).toEqual([{ build_url: null }])
    expect(await query('SELECT passkey_at FROM auth_session')).toEqual([{ passkey_at: null }])
    expect(await query('SELECT id FROM change')).toEqual([])
}

/** The highest id `release_event` has given out, on SQLite and D1. */
const ISSUED = `SELECT seq FROM sqlite_sequence WHERE name = 'release_event'`

const change = (changeId: string, releaseId: string, position: number) =>
    `INSERT INTO change (id, org_id, release_id, position, sha, message)
    VALUES ('${changeId}', '${ORG}', '${releaseId}', ${position}, '', 'fix: a thing')`

/** Writes of a server that does not know the new columns, and the rules of what is new. */
async function expectOldWritesAndNewRules(query: (statement: string) => Promise<Row[]>) {
    await query(run(id('e3'), 3, 'queued', 1))
    await query(release(id('d3'), 'v3.0.0', 'ready', null))
    await query(card(id('f6'), 'release:later'))
    await query(session(id('a4'), 'two'))
    expect(await query(`SELECT card_version, release_snapshot FROM run WHERE id = '${id('e3')}'`)).toEqual([
        { card_version: 0, release_snapshot: null }
    ])

    await query(releaseEvent(NEW_RELEASE, 'external_result'))
    await expect(query(releaseEvent(NEW_RELEASE, 'unheard_of'))).rejects.toThrow(/release_event_type_check/)

    await query(change(id('a7'), id('d3'), 0))
    await expect(query(change(id('a8'), id('d3'), 0))).rejects.toThrow(/change_release_position|position/i)
    await expect(query(change(id('a9'), id('dd'), 0))).rejects.toThrow(/foreign key/i)
    await expect(query(`UPDATE change SET issue_keys = 'none'`)).rejects.toThrow(/json/i)
    // Text on SQLite, jsonb on Postgres.
    const [kept] = await query('SELECT issue_keys FROM change')
    expect(typeof kept?.issue_keys === 'string' ? JSON.parse(kept.issue_keys) : kept?.issue_keys).toEqual([])

    // What hangs on a release still goes with it.
    await query(releaseEvent(id('d3'), 'announced'))
    await query(`DELETE FROM release WHERE id = '${id('d3')}'`)
    expect(await query(`SELECT id FROM release_event WHERE release_id = '${id('d3')}'`)).toEqual([])
    expect(await query('SELECT id FROM change')).toEqual([])
}

describe('upgrading a database that holds releases and runs', () => {
    it('on SQLite, as a server applies it, keeps every row', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'grant-upgrade-'))
        const path = join(dir, 'grant.db')

        try {
            const old = new Database(path)
            old.pragma('foreign_keys = ON')
            migrateSqlite(drizzleSqlite({ client: old }), { migrationsFolder: olderFolder('sqlite', dir) })
            for (const statement of ROWS) old.exec(statement)
            const read = (db: Database.Database) => async (statement: string) => {
                const prepared = db.prepare(statement)

                if (prepared.reader) return prepared.all() as Row[]
                prepared.run()

                return []
            }
            const named = (db: Database.Database, type: string) =>
                db.prepare('SELECT name FROM sqlite_master WHERE type = ? ORDER BY name').pluck().all(type)
            const before = await dump(read(old))
            const issued = old.prepare(ISSUED).pluck().get() as number
            const triggers = named(old, 'trigger')
            const indexes = named(old, 'index')
            old.close()

            await openSqlite(path).close()

            const db = new Database(path)
            db.pragma('foreign_keys = ON')

            try {
                expect((await dump(read(db), before.columns)).rows).toEqual(before.rows)
                await expectFilledIn(read(db))
                expect(named(db, 'trigger')).toEqual(
                    [
                        ...triggers,
                        // Apart from what was there, a table added since: audit_event's append-only rules.
                        'audit_event_delete',
                        'audit_event_insert_existing',
                        'audit_event_update_sealed',
                        'audit_event_update_unsealed'
                    ].sort()
                )
                expect(named(db, 'index')).toEqual(expect.arrayContaining([...indexes, 'run_card_due']))
                expect(named(db, 'table')).not.toContain('__new_release_event')
                expect(db.pragma('foreign_key_check')).toEqual([])
                expect(db.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }])
                // The rebuild restarts the counter from the highest id it copied, so the id of the newest event,
                // deleted before the upgrade, is given out again.
                const added = db.prepare(releaseEvent(NEW_RELEASE, 'enriched')).run()
                expect(added.lastInsertRowid).toBe(issued)
                // The scan for cards reads the runs that are due, not every run.
                const plan = db
                    .prepare(
                        'EXPLAIN QUERY PLAN SELECT id FROM run WHERE card_version < version AND id > ? ORDER BY id LIMIT 50'
                    )
                    .all('') as { detail: string }[]
                expect(plan.map((row) => row.detail).join()).toContain('run_card_due')
                await expectOldWritesAndNewRules(read(db))
            } finally {
                db.close()
            }
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('on D1, one batch for each file, keeps every row', async () => {
        const mf = new Miniflare({
            modules: true,
            script: 'export default { fetch() { return new Response("") } }',
            d1Databases: { DB: ids.next() }
        })

        try {
            const binding = await mf.getD1Database('DB')
            const apply = async (name: string) => {
                await binding.batch(
                    statementsOf('sqlite', name).map((statement) => binding.prepare(statement))
                )
            }
            const query = async (statement: string) =>
                (await binding.prepare(statement).all()).results as Row[]
            const { before: older, rest } = split('sqlite')

            for (const name of older) await apply(name)
            for (const statement of ROWS) await query(statement)
            const before = await dump(query)
            const [issued] = await query(ISSUED)

            for (const name of rest) await apply(name)

            expect((await dump(query, before.columns)).rows).toEqual(before.rows)
            await expectFilledIn(query)
            expect(await query('PRAGMA foreign_key_check')).toEqual([])
            const [added] = await query(`${releaseEvent(NEW_RELEASE, 'enriched')} RETURNING id`)
            expect(added?.id).toBe(issued?.seq)
            await expectOldWritesAndNewRules(query)
            expect(
                await query(
                    "SELECT name FROM sqlite_master WHERE name LIKE 'audit_event_%' AND type = 'trigger'"
                )
            ).toHaveLength(4)
        } finally {
            await mf.dispose()
        }
    })

    const pgUrl = process.env.GRANT_TEST_PG_URL

    it.skipIf(!pgUrl)('on Postgres, as a server applies it, keeps every row', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'grant-upgrade-'))
        const name = `grant_upgrade_${ids.next().replaceAll('-', '')}_${process.pid}`
        const admin = new Client({ connectionString: pgUrl })
        const url = new URL(pgUrl as string)

        url.pathname = `/${name}`
        await admin.connect()

        try {
            await admin.query(`CREATE DATABASE ${name}`)
            const db = new Client({ connectionString: url.toString() })

            try {
                await db.connect()
                const query = async (statement: string) => (await db.query(statement)).rows as Row[]

                await migratePg(drizzlePg({ client: db }), { migrationsFolder: olderFolder('pg', dir) })
                for (const statement of ROWS) await query(statement)
                const before = await dump(query)

                await (await openPg(url.toString())).close()

                expect((await dump(query, before.columns)).rows).toEqual(before.rows)
                await expectFilledIn(query)
                // The indexes the upgrade leaves, and that job_ready is not among them.
                const indexes = await query(`SELECT indexdef FROM pg_indexes
                    WHERE indexname IN ('job_ready', 'job_due', 'job_lapsing', 'job_spent', 'run_succeeded',
                        'run_waiting')
                    ORDER BY indexname`)
                expect(indexes.map((row) => row.indexdef)).toEqual(PG_INDEXES)
                const guards = await query(`SELECT tgname FROM pg_trigger
                    WHERE tgrelid = 'audit_event'::regclass AND NOT tgisinternal ORDER BY tgname`)
                expect(guards.map((row) => row.tgname)).toEqual([
                    'audit_event_delete',
                    'audit_event_truncate',
                    'audit_event_update'
                ])
                await expectOldWritesAndNewRules(query)
            } finally {
                await db.end()
                await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
            }
        } finally {
            await admin.end()
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it.skipIf(!pgUrl)('on Postgres, does not deadlock with a server that is still writing', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'grant-upgrade-'))
        const name = `grant_upgrade_beside_${ids.next().replaceAll('-', '')}_${process.pid}`
        const admin = new Client({ connectionString: pgUrl })
        const url = new URL(pgUrl as string)

        url.pathname = `/${name}`
        await admin.connect()

        try {
            await admin.query(`CREATE DATABASE ${name}`)
            const server = new Client({ connectionString: url.toString() })

            try {
                await server.connect()
                const older = olderFolder('pg', dir, 'CREATE INDEX "job_due"')
                await migratePg(drizzlePg({ client: server }), { migrationsFolder: older })

                // One write of the older server, the run first and its job after it, with the upgrade between.
                await server.query('BEGIN')
                await server.query('UPDATE run SET version = version WHERE false')
                const upgraded = openPg(url.toString()).then((store) => store.close())
                upgraded.catch(() => {})
                await vi.waitFor(async () => {
                    const waits = await server.query(
                        `SELECT 1 FROM pg_locks WHERE NOT granted AND relation = 'run'::regclass`
                    )
                    expect(waits.rowCount).toBe(1)
                })
                await server.query(job(id('f7'), 'pending', null))
                await server.query('COMMIT')
                await upgraded
            } finally {
                await server.end()
                await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
            }
        } finally {
            await admin.end()
            rmSync(dir, { recursive: true, force: true })
        }
    })
})
