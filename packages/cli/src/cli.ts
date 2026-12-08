// SPDX-License-Identifier: Apache-2.0
// The `grant` command line, as a function so it can be tested without a process (.plan/02, 09 §13).

import { parseArgs } from 'node:util'
import {
    API_BASE_PATH,
    type FetchLike,
    GrantApiError,
    parseGrantContext,
    type RunLink,
    reportRunEvent,
    reportRunFinish,
    toRunResultStatus
} from '@grantgate/sdk'

export interface CliIo {
    out(line: string): void
    err(line: string): void
    fetch?: FetchLike
    /** For tests; defaults to a real timer. */
    sleep?: (ms: number) => Promise<void>
}

/** Attempts at `finish` while Grant answers that the run is changing (503 `run.busy`). */
export const FINISH_ATTEMPTS = 4

const isBusy = (error: unknown) =>
    error instanceof GrantApiError && error.status === 503 && error.code === 'run.busy'

const usage = (version: string) => `grant ${version}

Usage: grant <command> [options]

Commands:
  run finish --status <status> [--note <text>] [--link <label>=<url>]...
                     Report the result of a run. Reads GRANT_CONTEXT.
                     <status>: success, failure or cancelled (GitHub's job.status),
                     or succeeded, failed, cancelled.
  run event [--note <text>] [--link <label>=<url>]...
                     Add a note or links to a run while it runs. Reads GRANT_CONTEXT.

Commands planned for Phase 1: release announce, project export, project import.

API base path: ${API_BASE_PATH}`

function parseLinks(values: string[] | undefined): RunLink[] | undefined {
    if (!values || values.length === 0) {
        return undefined
    }

    return values.map((value) => {
        const at = value.indexOf('=')

        if (at <= 0) {
            throw new GrantApiError(0, 'usage', `--link takes <label>=<url>, not "${value}".`)
        }

        return { label: value.slice(0, at), url: value.slice(at + 1) }
    })
}

export async function runCli(
    argv: string[],
    env: Record<string, string | undefined>,
    io: CliIo,
    version: string
): Promise<number> {
    let parsed: ReturnType<typeof parse>

    function parse() {
        return parseArgs({
            args: argv,
            allowPositionals: true,
            options: {
                version: { type: 'boolean', short: 'v' },
                help: { type: 'boolean', short: 'h' },
                status: { type: 'string' },
                note: { type: 'string' },
                link: { type: 'string', multiple: true }
            }
        })
    }

    try {
        parsed = parse()
    } catch (error) {
        io.err(`${(error as Error).message} Run "grant --help".`)
        return 2
    }

    const { values, positionals } = parsed
    const command = positionals.join(' ')

    if (values.version) {
        io.out(version)
        return 0
    }

    if (values.help || positionals.length === 0) {
        io.out(usage(version))
        return 0
    }

    if (command !== 'run finish' && command !== 'run event') {
        io.err(`Unknown command: ${command}. Run "grant --help".`)
        return 2
    }

    try {
        const context = parseGrantContext(env.GRANT_CONTEXT)
        const links = parseLinks(values.link)
        const details = {
            ...(values.note !== undefined && { note: values.note }),
            ...(links && { links })
        }

        if (command === 'run finish') {
            const status = toRunResultStatus(values.status ?? '')

            if (!status) {
                io.err('--status must be success, failure or cancelled (or succeeded, failed, cancelled).')
                return 2
            }

            const sleep =
                io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
            let run: Awaited<ReturnType<typeof reportRunFinish>> | undefined

            // Nothing is recorded on a busy answer, so sending the same result again is safe.
            for (let attempt = 1; !run; attempt++) {
                try {
                    run = await reportRunFinish(context, { status, ...details }, io.fetch)
                } catch (error) {
                    if (!isBusy(error) || attempt >= FINISH_ATTEMPTS) {
                        throw error
                    }

                    await sleep(1000 * attempt)
                }
            }

            io.out(`Grant recorded run #${run.number} as ${run.status}.`)
            return 0
        }

        if (!details.note && !details.links) {
            io.err('run event needs --note or --link.')
            return 2
        }

        const run = await reportRunEvent(context, details, io.fetch)

        io.out(`Grant added the event to run #${run.number}.`)
        return 0
    } catch (error) {
        if (
            error instanceof GrantApiError &&
            error.status === 409 &&
            error.code === 'run.invalid_transition'
        ) {
            if (command === 'run finish') {
                // The result is already known (the provider's webhook may have won): not this step's failure.
                io.err(`Grant kept the earlier result: ${error.message}`)
                return 0
            }

            // A late note should not fail a deploy that worked, but it must not look delivered either.
            io.err(`Warning: Grant did not add the event: ${error.message}`)
            return 0
        }

        io.err(error instanceof Error ? error.message : String(error))
        return error instanceof GrantApiError && error.code === 'usage' ? 2 : 1
    }
}
