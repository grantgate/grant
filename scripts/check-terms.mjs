// SPDX-License-Identifier: Apache-2.0
// Grant is a general-purpose open-source project. Names of the organisation and product it grew out
// of must not appear anywhere in the repository: not in code, comments, tests, fixtures or docs.

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const banned = /popdeal|fazwaz/i
const self = 'scripts/check-terms.mjs'

const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
    encoding: 'utf8'
})
    .split('\n')
    .filter((file) => file && file !== self && file !== 'pnpm-lock.yaml')

const hits = []

for (const file of files) {
    if (banned.test(file)) {
        hits.push(`${file} (file name)`)
    }

    let text

    try {
        text = readFileSync(file, 'utf8')
    } catch {
        continue
    }

    text.split('\n').forEach((line, index) => {
        if (banned.test(line)) {
            hits.push(`${file}:${index + 1}`)
        }
    })
}

if (hits.length > 0) {
    console.error(`Banned project-specific names found (see AGENTS.md):\n  ${hits.join('\n  ')}`)
    process.exit(1)
}

console.log(`No banned names in ${files.length} files`)
