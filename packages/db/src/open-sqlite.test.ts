// SPDX-License-Identifier: Apache-2.0
// A database SQLite may only read is refused when it is opened, not at the first write. Root may always
// write, so what rests on a mode is left out for root.

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openSqlite } from './open.ts'

const asRoot = process.getuid?.() === 0

describe('openSqlite, asking whether it may write', () => {
    let dir: string
    let path: string

    beforeEach(async () => {
        dir = mkdtempSync(join(tmpdir(), 'grant-open-'))
        path = join(dir, 'grant.db')
        await openSqlite(path).close()
    })

    afterEach(() => {
        vi.restoreAllMocks()
        rmSync(dir, { recursive: true, force: true })
    })

    it.skipIf(asRoot).each(['', '-wal', '-shm'])(
        'refuses a database where grant.db%s may only be read, and closes it',
        (end) => {
            if (end) writeFileSync(path + end, 'left behind')
            chmodSync(path + end, 0o400)
            const close = vi.spyOn(Database.prototype, 'close')

            expect(() => openSqlite(path)).toThrow(expect.objectContaining({ code: 'SQLITE_READONLY' }))
            expect(close).toHaveBeenCalledOnce()
        }
    )

    it('opens one it may write, a stale -journal and all, and leaves it as it was', async () => {
        const before = new Database(path)
        before.pragma('user_version = 7')
        before.close()
        // A zeroed header holds nothing to roll back.
        writeFileSync(`${path}-journal`, Buffer.alloc(32), { mode: 0o400 })

        await openSqlite(path).close()

        const after = new Database(path)
        expect(after.pragma('user_version', { simple: true })).toBe(7)
        after.close()
    })

    // Waits out the five seconds SQLite is given to get the lock.
    it('opens one whose write lock another connection holds', async () => {
        const holder = new Database(path)
        holder.exec('BEGIN IMMEDIATE')

        await openSqlite(path).close()

        holder.close()
    })
})

describe('openSqlite, reading and then writing in one step', () => {
    it('holds the write lock from before it reads, so that no other process writes in between', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'grant-write-'))
        const path = join(dir, 'grant.db')
        const store = openSqlite(path)
        const other = new Database(path, { timeout: 0 })

        try {
            other.exec(`
                INSERT INTO auth_organization (id, name, slug, created_at) VALUES ('o', 'Acme', 'acme', 0);
                INSERT INTO auth_user (id, name, email, email_verified, created_at, updated_at)
                    VALUES ('u', 'Sam', 'sam@acme.test', 1, 0, 0);
                INSERT INTO auth_member (id, organization_id, user_id, role, created_at)
                    VALUES ('m', 'o', 'u', 'member', 0);
            `)
            const prepare = Database.prototype.prepare
            let refused: unknown
            vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (
                this: never,
                source: string
            ) {
                if (source.startsWith('update "auth_member"') && refused === undefined) {
                    try {
                        other.exec("UPDATE auth_organization SET name = 'Other'")
                        refused = null
                    } catch (error) {
                        refused = error
                    }
                }

                return prepare.call(this, source)
            })

            const writes = store.authDatabase.memberWrites(store.authDatabase.db)
            expect(await writes.setRole('m', 'admin')).toMatchObject({ before: 'member', changed: true })
            expect(refused).toMatchObject({ code: 'SQLITE_BUSY' })
        } finally {
            vi.restoreAllMocks()
            other.close()
            await store.close()
            rmSync(dir, { recursive: true, force: true })
        }
    })
})
