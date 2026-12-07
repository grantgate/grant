// SPDX-License-Identifier: Apache-2.0
// Every source file carries an SPDX header (16 §3.1). Runs in CI and in `pnpm check`.

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
    encoding: 'utf8'
})
    .split('\n')
    // A tracked file deleted in the working tree is still listed by git until the deletion is committed.
    .filter((file) => /\.(ts|tsx|mjs|cjs|js|css)$/.test(file) && existsSync(file))

const missing = files.filter((file) => {
    const head = readFileSync(file, 'utf8').split('\n').slice(0, 3).join('\n')

    return !head.includes('SPDX-License-Identifier: Apache-2.0')
})

if (missing.length > 0) {
    console.error(
        `Missing "SPDX-License-Identifier: Apache-2.0" in the first 3 lines of:\n  ${missing.join('\n  ')}`
    )
    process.exit(1)
}

console.log(`SPDX headers present in ${files.length} files`)
