// SPDX-License-Identifier: Apache-2.0
// Verify upgrades over existing data, not only migration into a fresh database.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { Client } from 'pg'
import { describe, expect, it } from 'vitest'
import { ids } from './harness.fixtures.ts'
import { migrationsFolder } from './open.ts'

/** Separate the older migrations from the upgrade starting with a new table, or a column added to one. */
function migrations(
    dialect: 'sqlite' | 'pg',
    table: 'connection' | 'approval' | 'audit_event' | 'project_ids' = 'connection'
) {
    const folder = migrationsFolder(dialect)
    const all = readdirSync(folder)
        .sort()
        .map((name) =>
            readFileSync(join(folder, name, 'migration.sql'), 'utf8')
                .split('--> statement-breakpoint')
                .map((statement) => statement.trim())
                .filter(Boolean)
        )
    const createTable = dialect === 'sqlite' ? `CREATE TABLE \`${table}\`` : `CREATE TABLE "${table}"`
    const added = table === 'project_ids' ? table : createTable
    const upgrade = all.findIndex((statements) => statements.some((statement) => statement.includes(added)))
    if (upgrade < 0) throw new Error(`Missing ${dialect} migration for ${table}`)

    return { before: all.slice(0, upgrade), rest: all.slice(upgrade) }
}

const ORG = '0193f2c4-0000-7000-8000-0000000000aa'
const PROJECT = '0193f2c4-0000-7000-8000-0000000000bb'
const REVISION = '0193f2c4-0000-7000-8000-0000000000cc'
const NOWHERE = '0193f2c4-0000-7000-8000-0000000000dd'
const AT = '2026-12-01T00:00:00.000Z'

describe('upgrading to connections', () => {
    it('on SQLite, drops usages that name no connection, then refuses new ones', () => {
        const dir = mkdtempSync(join(tmpdir(), 'grant-migrate-'))
        const db = new Database(join(dir, 'grant.db'))

        try {
            db.pragma('foreign_keys = ON')

            const { before, rest } = migrations('sqlite')

            for (const statement of before.flat()) {
                db.exec(statement)
            }

            db.prepare(
                'INSERT INTO project (id, org_id, slug, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
            ).run(PROJECT, ORG, 'web', 'Web', AT, AT)
            db.prepare(
                'INSERT INTO project_connection_usage (project_id, org_id, revision_id, connection_id, path) VALUES (?, ?, ?, ?, ?)'
            ).run(PROJECT, ORG, REVISION, NOWHERE, 'actions[a].inputs[b].options.remote.connection')

            for (const statement of rest.flat()) {
                db.exec(statement)
            }

            expect(db.prepare('SELECT count(*) AS n FROM project_connection_usage').get()).toEqual({ n: 0 })
            expect(() =>
                db
                    .prepare(
                        'INSERT INTO project_connection_usage (project_id, org_id, revision_id, connection_id, path) VALUES (?, ?, ?, ?, ?)'
                    )
                    .run(PROJECT, ORG, REVISION, NOWHERE, 'sources[repo].connection')
            ).toThrow(/connection_missing/)
        } finally {
            db.close()
            rmSync(dir, { recursive: true, force: true })
        }
    })

    const pgUrl = process.env.GRANT_TEST_PG_URL

    it.skipIf(!pgUrl)(
        'on Postgres, drops usages that name no connection, then refuses new ones',
        async () => {
            const name = `grant_migrate_${ids.next().replaceAll('-', '')}_${process.pid}`
            const admin = new Client({ connectionString: pgUrl })
            const url = new URL(pgUrl as string)

            url.pathname = `/${name}`
            await admin.connect()
            await admin.query(`CREATE DATABASE ${name}`)

            const db = new Client({ connectionString: url.toString() })

            try {
                await db.connect()

                const { before, rest } = migrations('pg')

                for (const statement of before.flat()) {
                    await db.query(statement)
                }

                await db.query(
                    'INSERT INTO project (id, org_id, slug, name, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)',
                    [PROJECT, ORG, 'web', 'Web', AT]
                )
                await db.query(
                    'INSERT INTO project_connection_usage (project_id, org_id, revision_id, connection_id, path) VALUES ($1, $2, $3, $4, $5)',
                    [PROJECT, ORG, REVISION, NOWHERE, 'actions[a].inputs[b].options.remote.connection']
                )

                for (const statement of rest.flat()) {
                    await db.query(statement)
                }

                expect(
                    (await db.query('SELECT count(*)::int AS n FROM project_connection_usage')).rows
                ).toEqual([{ n: 0 }])
                await expect(
                    db.query(
                        'INSERT INTO project_connection_usage (project_id, org_id, revision_id, connection_id, path) VALUES ($1, $2, $3, $4, $5)',
                        [PROJECT, ORG, REVISION, NOWHERE, 'sources[repo].connection']
                    )
                ).rejects.toThrow(/project_connection_usage_connection_fkey/)
            } finally {
                await db.end()
                await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
                await admin.end()
            }
        }
    )
})

const DEADLINE = '2026-12-02T00:00:00.000Z'
const PENDING_RUN = `INSERT INTO run
    (id, org_id, project_id, number, action_id, release_id, status, lock_key, actor_id, source,
     config_revision_id, release_revision, approvals_required, expires_at, created_at, updated_at)
    VALUES ('${NOWHERE}', '${ORG}', '${PROJECT}', 1, 'ship', '${REVISION}', 'awaiting_approval',
            'release-lock', 'user:requester', 'web', '${REVISION}', 3, 2, '${DEADLINE}', '${AT}', '${AT}')`
const PENDING_EVENT = `INSERT INTO run_event (org_id, run_id, type, to_status, actor, created_at)
    VALUES ('${ORG}', '${NOWHERE}', 'status_changed', 'awaiting_approval', 'system', '${AT}')`
const PENDING_STATE = {
    status: 'awaiting_approval',
    lock_key: 'release-lock',
    approvals_required: 2,
    config_revision_id: REVISION,
    release_revision: 3,
    version: 1
}
const READ_PENDING = `SELECT status, lock_key, approvals_required, config_revision_id, release_revision, version,
    expires_at FROM run WHERE id = '${NOWHERE}'`
const READ_EVENTS = `SELECT type, to_status FROM run_event WHERE run_id = '${NOWHERE}'`
const PENDING_EVENTS = [{ type: 'status_changed', to_status: 'awaiting_approval' }]

describe('upgrading to approval storage', () => {
    it.each(['UTF-8', 'UTF-16'] as const)(
        'on SQLite %s, preserves a pending run without backfilling votes',
        (encoding) => {
            const db = new Database(':memory:')
            try {
                db.pragma(`encoding = '${encoding}'`)
                db.pragma('foreign_keys = ON')
                const { before, rest } = migrations('sqlite', 'approval')
                for (const statement of before.flat()) db.exec(statement)
                db.exec(PENDING_RUN)
                db.exec(PENDING_EVENT)
                for (const statement of rest.flat()) db.exec(statement)
                expect(db.prepare(READ_PENDING).get()).toEqual({ ...PENDING_STATE, expires_at: DEADLINE })
                expect(db.prepare(READ_EVENTS).all()).toEqual(PENDING_EVENTS)
                expect(db.prepare('SELECT id FROM approval').all()).toEqual([])
                db.prepare(
                    'INSERT INTO auth_organization (id, name, slug, created_at) VALUES (?, ?, ?, ?)'
                ).run(ORG, 'Acme', 'acme', AT)
                const vote = db.prepare(`INSERT INTO approval
                (id, org_id, subject_type, subject_id, decision, approver_id, source, created_at)
                VALUES (?, ?, 'run', ?, 'approved', ?, 'web', ?)`)
                vote.run(REVISION, ORG, NOWHERE, PROJECT, AT)
                expect(() => vote.run(ids.next(), ORG, `${NOWHERE}\0extra`, PROJECT, AT)).toThrow(
                    /approval_subject_id_uuid/
                )
                expect(db.pragma('foreign_key_check')).toEqual([])
            } finally {
                db.close()
            }
        }
    )

    const pgUrl = process.env.GRANT_TEST_PG_URL
    it.skipIf(!pgUrl)(
        'on Postgres, preserves a pending run and its history without backfilling votes',
        async () => {
            const name = `grant_approval_${ids.next().replaceAll('-', '')}_${process.pid}`
            const admin = new Client({ connectionString: pgUrl })
            const url = new URL(pgUrl as string)
            url.pathname = `/${name}`
            await admin.connect()
            try {
                await admin.query(`CREATE DATABASE ${name}`)
                const db = new Client({ connectionString: url.toString() })
                try {
                    await db.connect()
                    const { before, rest } = migrations('pg', 'approval')
                    for (const statement of before.flat()) await db.query(statement)
                    await db.query(PENDING_RUN)
                    await db.query(PENDING_EVENT)
                    for (const statement of rest.flat()) await db.query(statement)
                    expect((await db.query(READ_PENDING)).rows).toEqual([
                        { ...PENDING_STATE, expires_at: new Date(DEADLINE) }
                    ])
                    expect((await db.query(READ_EVENTS)).rows).toEqual(PENDING_EVENTS)
                    expect((await db.query('SELECT id FROM approval')).rows).toEqual([])
                } finally {
                    await db.end()
                    await admin.query(`DROP DATABASE ${name} WITH (FORCE)`)
                }
            } finally {
                await admin.end()
            }
        }
    )
})

const AUDIT_EVENT_SQLITE = `INSERT INTO audit_event
    (id, org_id, occurred_at, actor_type, actor_id, action, subject_type, subject_id)
    VALUES (?, ?, ?, 'user', 'user:alex', 'run.created', 'project', ?)`
const AUDIT_EVENT_PG = `INSERT INTO audit_event
    (id, org_id, occurred_at, actor_type, actor_id, action, subject_type, subject_id)
    VALUES ($1, $2, $3, 'user', 'user:alex', 'run.created', 'project', $4)`

describe('upgrading to audit events', () => {
    it('on SQLite, keeps existing rows and refuses to remove an event afterwards', () => {
        const db = new Database(':memory:')
        try {
            db.pragma('foreign_keys = ON')
            const { before, rest } = migrations('sqlite', 'audit_event')
            for (const statement of before.flat()) db.exec(statement)
            db.prepare('INSERT INTO auth_organization (id, name, slug, created_at) VALUES (?, ?, ?, ?)').run(
                ORG,
                'Acme',
                'acme',
                AT
            )
            db.prepare(
                'INSERT INTO project (id, org_id, slug, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
            ).run(PROJECT, ORG, 'web', 'Web', AT, AT)
            for (const statement of rest.flat()) db.exec(statement)
            expect(db.prepare('SELECT id, name FROM auth_organization').all()).toEqual([
                { id: ORG, name: 'Acme' }
            ])
            expect(db.prepare('SELECT id, name FROM project').all()).toEqual([{ id: PROJECT, name: 'Web' }])
            db.prepare(AUDIT_EVENT_SQLITE).run(NOWHERE, ORG, AT, PROJECT)
            expect(() => db.prepare('DELETE FROM audit_event WHERE id = ?').run(NOWHERE)).toThrow(
                /audit_event is append-only/
            )
        } finally {
            db.close()
        }
    })

    const pgUrl = process.env.GRANT_TEST_PG_URL
    it.skipIf(!pgUrl)(
        'on Postgres, keeps existing rows and refuses to remove an event afterwards',
        async () => {
            const name = `grant_audit_${ids.next().replaceAll('-', '')}_${process.pid}`
            const admin = new Client({ connectionString: pgUrl })
            const url = new URL(pgUrl as string)
            url.pathname = `/${name}`
            await admin.connect()
            try {
                await admin.query(`CREATE DATABASE ${name}`)
                const db = new Client({ connectionString: url.toString() })
                try {
                    await db.connect()
                    const { before, rest } = migrations('pg', 'audit_event')
                    for (const statement of before.flat()) await db.query(statement)
                    await db.query(
                        'INSERT INTO auth_organization (id, name, slug, created_at) VALUES ($1, $2, $3, $4)',
                        [ORG, 'Acme', 'acme', AT]
                    )
                    await db.query(
                        'INSERT INTO project (id, org_id, slug, name, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)',
                        [PROJECT, ORG, 'web', 'Web', AT]
                    )
                    for (const statement of rest.flat()) await db.query(statement)
                    expect((await db.query('SELECT id, name FROM auth_organization')).rows).toEqual([
                        { id: ORG, name: 'Acme' }
                    ])
                    expect((await db.query('SELECT id, name FROM project')).rows).toEqual([
                        { id: PROJECT, name: 'Web' }
                    ])
                    await db.query(AUDIT_EVENT_PG, [NOWHERE, ORG, AT, PROJECT])
                    await expect(
                        db.query('DELETE FROM audit_event WHERE id = $1', [NOWHERE])
                    ).rejects.toThrow(/audit_event is append-only/)
                } finally {
                    await db.end()
                    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
                }
            } finally {
                await admin.end()
            }
        }
    )
})

const OLD_CONNECTION = `INSERT INTO connection (id, org_id, kind, name, connector_version, created_at, updated_at)
    VALUES ('${NOWHERE}', '${ORG}', 'http', 'api', '0.1.0', '${AT}', '${AT}')`
const OLD_ORG = `INSERT INTO auth_organization (id, name, slug, created_at) VALUES ('${ORG}', 'Acme', 'acme', '${AT}')`
const LIMITS = 'SELECT name, project_ids, protected_only FROM connection'

describe('upgrading to limits on connections', () => {
    it('on SQLite, leaves a connection there was open to every project and any environment', () => {
        const db = new Database(':memory:')
        try {
            db.pragma('foreign_keys = ON')
            const { before, rest } = migrations('sqlite', 'project_ids')
            for (const statement of before.flat()) db.exec(statement)
            db.exec(OLD_ORG)
            db.exec(OLD_CONNECTION)
            for (const statement of rest.flat()) db.exec(statement)
            expect(db.prepare(LIMITS).all()).toEqual([{ name: 'api', project_ids: null, protected_only: 0 }])
            // A server of the version before writes neither.
            db.exec(OLD_CONNECTION.replace(NOWHERE, REVISION).replace("'api'", "'second'"))
            expect(db.prepare(`${LIMITS} WHERE name = 'second'`).all()).toEqual([
                { name: 'second', project_ids: null, protected_only: 0 }
            ])
        } finally {
            db.close()
        }
    })

    const pgUrl = process.env.GRANT_TEST_PG_URL
    it.skipIf(!pgUrl)(
        'on Postgres, leaves a connection there was open to every project and any environment',
        async () => {
            const name = `grant_limits_${ids.next().replaceAll('-', '')}_${process.pid}`
            const admin = new Client({ connectionString: pgUrl })
            const url = new URL(pgUrl as string)
            url.pathname = `/${name}`
            await admin.connect()
            try {
                await admin.query(`CREATE DATABASE ${name}`)
                const db = new Client({ connectionString: url.toString() })
                try {
                    await db.connect()
                    const { before, rest } = migrations('pg', 'project_ids')
                    for (const statement of before.flat()) await db.query(statement)
                    await db.query(OLD_ORG)
                    await db.query(OLD_CONNECTION)
                    for (const statement of rest.flat()) await db.query(statement)
                    expect((await db.query(LIMITS)).rows).toEqual([
                        { name: 'api', project_ids: null, protected_only: false }
                    ])
                } finally {
                    await db.end()
                    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
                }
            } finally {
                await admin.end()
            }
        }
    )
})
