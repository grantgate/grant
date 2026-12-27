// SPDX-License-Identifier: Apache-2.0
// Which indexes SQLite reads a release's runs by. It has no statistics here, as Grant gathers none.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openSqlite } from './open.ts'
import type { RunListQuery } from './run-reads.ts'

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
        const statements = prepare.mock.calls.map(([sql]) => sql).filter((sql) => /from\s+"?run\b/i.test(sql))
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

    it('walks one project’s runs for what succeeded last in its environments', async () => {
        const [plan] = await plansOf(() => store.findLastSucceeded({ orgId: ID }, ID, ['prod', 'staging']))

        // No index leads with what is asked for: every run of the project is looked at.
        expect(plan).toMatch(/SEARCH run USING INDEX run_project_(number|recent) \(project_id=\?\)/)
    })
})
