#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// The `grant` executable.

import { readFileSync } from 'node:fs'
import { runCli } from './cli.ts'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string
}

process.exitCode = await runCli(
    process.argv.slice(2),
    process.env,
    { out: (line) => console.log(line), err: (line) => console.error(line) },
    pkg.version
)
