// SPDX-License-Identifier: Apache-2.0
// Which index SQLite reads a release's runs by. It has no statistics here, as Grant gathers none.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openSqlite } from './open.ts'
import type { RunListQuery } from './run-reads.ts'

/** An id that nothing has: the plan is what is asked for, and no row. */
const ID = '0193d1f2-0000-7000-8000-000000000001'

describe('the index a release’s runs are listed by, on SQLite', () => {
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

    /** How SQLite would run the statement that the store makes for `query`. */
    async function planOf(query: Partial<RunListQuery> & { projectId: string }) {
        const prepare = vi.spyOn(Database.prototype, 'prepare')
        await store.listRuns({ orgId: ID }, { limit: 50, ...query } as RunListQuery)
        const statement = prepare.mock.calls.map(([sql]) => sql).find((sql) => sql.includes('from "run"'))
        prepare.mockRestore()
        if (!statement) throw new Error('the list was not read')
        const db = new Database(join(dir, 'grant.db'), { readonly: true })
        const rows = db
            .prepare(`EXPLAIN QUERY PLAN ${statement}`)
            .all(...Array.from({ length: statement.split('?').length - 1 }, () => '')) as { detail: string }[]
        db.close()

        return rows.map(({ detail }) => detail).join('; ')
    }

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
})
