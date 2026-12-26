// SPDX-License-Identifier: Apache-2.0
// First refusals that are stood in, which hold whoever runs them; then real files. Root may always write, so
// what rests on a mode is left out for root.

import { chmodSync, constants, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSqlite } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { refusedDatabase } from './database-access.ts'

const failure = (code: string, path?: string) => Object.assign(new Error('failure'), { code, path })
/** Refuses what is listed. A folder that is listed may still be entered, unless it is shut. */
const standIn = (refused: Record<string, string>, shut = false) => {
    return (path: string, mode: number) => (mode === constants.X_OK && !shut ? undefined : refused[path])
}
const names = ['', '/grant.db', '/grant.db-wal', '/grant.db-shm', '/grant.db-journal']
const all = Object.fromEntries(names.map((name) => [`/no-such${name}`, 'EACCES']))
const told = (refused: Record<string, string>, code = 'SQLITE_CANTOPEN', url = 'file:/no-such/grant.db') =>
    refusedDatabase(url, failure(code), standIn(refused), 7)
const asRoot = process.getuid?.() === 0

describe('stood-in refusals', () => {
    it('names every path that is refused, each with its code, and the user', () => {
        const listed = Object.keys(all).map((path) => `${path} (EACCES)`)

        expect(told(all)).toContain(`${listed.join(', ')} may not be used by uid 7. The path comes from`)
    })

    it('names a folder that may not be entered alone, for nothing behind it can be asked', () => {
        const message = refusedDatabase(
            'file:/no-such/grant.db',
            failure('SQLITE_CANTOPEN'),
            standIn(all, true),
            7
        )

        expect(message).toContain('database: /no-such (EACCES) may not be used')
    })

    it.each(['SQLITE_READONLY_ROLLBACK', 'SQLITE_CANTOPEN_ISDIR', 'EACCES', 'EPERM', 'EROFS'])(
        'answers a failure of code %s, without a user id where there is none',
        (code) => {
            const seen = standIn({ '/no-such/grant.db-wal': 'EROFS' })

            expect(refusedDatabase('file:/no-such/grant.db', failure(code), seen, null)).toContain(
                'grant.db-wal (EROFS) may not be used.'
            )
        }
    )

    it('says of its own folder only that it cannot be made, and of no other path the error names', () => {
        const url = 'file:/no-such/new/grant.db'
        const made = refusedDatabase(url, failure('EACCES', '/no-such/new'), standIn({}), 7)

        expect(made).toContain('the folder /no-such/new cannot be made (EACCES). The path comes from')
        expect(refusedDatabase(url, failure('EACCES', '/app/0000.sql'), standIn({}), 7)).toBeUndefined()
    })

    it('says nothing where nothing is refused, the cause is another or the database is Postgres', () => {
        expect(told({})).toBeUndefined()
        expect(told(all, 'SQLITE_NOTADB')).toBeUndefined()
        expect(told(all, 'EACCES', 'postgres://db.invalid/grant')).toBeUndefined()
    })
})

describe('real files', () => {
    let root: string
    let path: string

    beforeEach(async () => {
        root = realpathSync(mkdtempSync(join(tmpdir(), 'grant-database-')))
        path = join(root, 'grant.db')
        await openSqlite(path).close()
    })

    afterEach(() => {
        // Put back here, so that a test that fails with the folder closed to writing leaves nothing behind.
        chmodSync(root, 0o700)
        rmSync(root, { recursive: true, force: true })
    })

    it('says that a folder stands where the file should', () => {
        const message = refusedDatabase(`file:${root}`, failure('SQLITE_CANTOPEN'))

        expect(message).toBe(
            `cannot open the database: ${root} is a directory. GRANT_DATABASE_URL must name a file in it.`
        )
    })

    it.skipIf(asRoot)('names a folder that may not be written', () => {
        chmodSync(root, 0o500)
        expect(() => openSqlite(path)).toThrow(expect.objectContaining({ code: 'SQLITE_READONLY_DIRECTORY' }))
        const message = refusedDatabase(`file:${path}`, failure('SQLITE_READONLY_DIRECTORY'))

        expect(message).toContain(`${root} (EACCES) may not be used by uid ${process.getuid?.()}`)
    })

    it.skipIf(asRoot)('names the file and what SQLite made beside it with the same mode', () => {
        chmodSync(path, 0o400)
        expect(() => openSqlite(path)).toThrow()

        expect(refusedDatabase(`file:${path}`, failure('SQLITE_READONLY'))).toContain(
            `database: ${path} (EACCES), ${path}-wal (EACCES), ${path}-shm (EACCES) may not be used`
        )
    })

    it.skipIf(asRoot)('follows a link to the files beside its target', () => {
        writeFileSync(`${path}-wal`, 'left behind', { mode: 0o400 })
        symlinkSync(path, join(root, 'link.db'))

        const message = refusedDatabase(`file:${root}/link.db`, failure('SQLITE_READONLY'))

        expect(message).toContain(`database: ${path}-wal (EACCES) may`)
    })
})
