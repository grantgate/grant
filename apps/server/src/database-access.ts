// SPDX-License-Identifier: Apache-2.0
// Which part of a SQLite database the server may not use, for the line that says why it cannot start. Facts
// only: the path, what the system answered and who asked.

import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { errorFields } from './error-text.ts'

/** The code a use of the path is refused with. Undefined where it is allowed or nothing is there. */
function diskRefusal(path: string, mode: number): string | undefined {
    try {
        accessSync(path, mode)
    } catch (error) {
        const { code } = error as NodeJS.ErrnoException
        return code === 'ENOENT' ? undefined : code
    }
}

/** The path with its links followed; itself where nothing is there. */
function real(path: string) {
    try {
        return realpathSync(path)
    } catch {
        return resolve(path)
    }
}

function isDirectory(path: string) {
    try {
        return statSync(path).isDirectory()
    } catch {
        return false
    }
}

const ENDING =
    'The path comes from GRANT_DATABASE_URL. The server must be able to write the folder of the database and every file of the database in it. In the container image, /data must belong to the user the server runs as.'

/** Undefined where nothing of a SQLite database is refused: the failure is then told as any other. */
export function refusedDatabase(
    url: string,
    error: unknown,
    refusal = diskRefusal,
    uid = process.getuid?.() ?? null
) {
    const code = errorFields(error).code ?? ''

    if (!url.startsWith('file:') || !/^(SQLITE_CANTOPEN|SQLITE_READONLY|EACCES|EPERM|EROFS)/.test(code)) {
        return undefined
    }

    const file = real(url.slice('file:'.length))
    const kept = ['', '-wal', '-shm', '-journal'].map((end) => file + end)
    const told = (what: string) => `cannot open the database: ${what}. ${ENDING}`
    const directory = kept.find(isDirectory)

    if (directory === file) {
        return `cannot open the database: ${file} is a directory. GRANT_DATABASE_URL must name a file in it.`
    }

    if (directory) return told(`${directory} is a directory, and a file is needed`)

    const folder = dirname(file)
    // Behind a folder that may not be entered every name is refused, whether or not anything is there.
    const asked = refusal(folder, constants.X_OK) ? [folder] : [folder, ...kept]
    const refused = asked.flatMap((path) => {
        const use = path === folder ? constants.X_OK : constants.R_OK
        const answer = refusal(path, constants.W_OK | use)

        return answer ? [`${path} (${answer})`] : []
    })

    if (refused.length > 0) {
        return told(`${refused.join(', ')} may not be used${uid === null ? '' : ` by uid ${uid}`}`)
    }

    // A folder that could not be made. It may not be there, and a folder above it may be what refuses.
    const at = (error as NodeJS.ErrnoException).path
    return at && resolve(at) === folder ? told(`the folder ${folder} cannot be made (${code})`) : undefined
}
