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
