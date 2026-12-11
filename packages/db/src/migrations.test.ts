// SPDX-License-Identifier: Apache-2.0
// Upgrading a database that already has data (.plan/10 D-10.31): the migration that adds connections must
// apply over usages recorded before connections existed, which name none, on SQLite and on Postgres.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { Client } from 'pg'
import { describe, expect, it } from 'vitest'
import { ids } from './harness.fixtures.ts'
import { migrationsFolder } from './open.ts'

/** Each migration's statements, oldest first, and the index of the one that creates `connection`. */
function migrations(dialect: 'sqlite' | 'pg') {
    const folder = migrationsFolder(dialect)
    const all = readdirSync(folder)
        .sort()
        .map((name) =>
            readFileSync(join(folder, name, 'migration.sql'), 'utf8')
                .split('--> statement-breakpoint')
                .map((statement) => statement.trim())
                .filter(Boolean)
        )
    const connections = all.findIndex((statements) =>
        statements.some((statement) => /CREATE TABLE [`"]connection[`"]/.test(statement))
    )

    return { before: all.slice(0, connections), rest: all.slice(connections) }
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
