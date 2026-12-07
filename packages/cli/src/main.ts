#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// The `grant` command line. Commands are added in Phase 1 (02, 09 §13).

import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { API_BASE_PATH } from '@grantgate/sdk'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string
}

const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        version: { type: 'boolean', short: 'v' },
        help: { type: 'boolean', short: 'h' }
    }
})

if (values.version) {
    console.log(pkg.version)
} else if (values.help || positionals.length === 0) {
    console.log(`grant ${pkg.version}

Usage: grant <command> [options]

Commands (Phase 1):
  release announce   Announce a release to Grant
  run finish         Report the result of a run (reads GRANT_CONTEXT)
  project export     Export a project's config document
  project import     Import a project from a config document

API base path: ${API_BASE_PATH}`)
} else {
    console.error(`Unknown command: ${positionals.join(' ')}. Run "grant --help".`)
    process.exitCode = 1
}
