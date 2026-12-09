// SPDX-License-Identifier: Apache-2.0
// The `grant` command line, as a function so it can be tested without a process (.plan/02, 09 §13).

import { parseArgs } from 'node:util'
import {
    type AnnouncedRelease,
    type AnnounceStatus,
    API_BASE_PATH,
    announceRelease,
    type FetchLike,
    GrantApiError,
    parseGrantContext,
    type ReleaseAnnouncement,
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

/** Announces another request is writing the same release: sending it again is safe (09 D-09.25). */
const isContended = (error: unknown) =>
    error instanceof GrantApiError && error.status === 503 && error.code === 'release.contended'

const ANNOUNCE_STATUSES: readonly AnnounceStatus[] = ['building', 'ready', 'failed']

const usage = (version: string) => `grant ${version}

Usage: grant <command> [options]

Commands:
  run finish --status <status> [--note <text>] [--link <label>=<url>]...
                     Report the result of a run. Reads GRANT_CONTEXT.
                     <status>: success, failure or cancelled (GitHub's job.status),
                     or succeeded, failed, cancelled.
  run event [--note <text>] [--link <label>=<url>]...
                     Add a note or links to a run while it runs. Reads GRANT_CONTEXT.
  release announce --tag <tag> [--project <id|slug>] [--type <id>] [--commit <sha>]
                   [--ref <ref>] [--status building|ready|failed] [--url <url>]
                   [--attempt <n>] [--field <key>=<value>]...
                     Announce a release. Reads GRANT_URL, GRANT_TOKEN (a project CI token)
                     and GRANT_PROJECT. On GitHub Actions, the tag (on a tag push), commit,
                     ref, run attempt and run URL come from the run unless given.

Commands planned for Phase 1: project export, project import.

API base path: ${API_BASE_PATH}`

function usageError(message: string): never {
    throw new GrantApiError(0, 'usage', message)
}

/** `key=value` pairs; a key given twice is a mistake, not an override. */
function parseFields(values: string[] | undefined): Record<string, string> | undefined {
    if (!values || values.length === 0) {
        return undefined
    }

    const fields: Record<string, string> = {}

    for (const value of values) {
        const at = value.indexOf('=')

        if (at <= 0) {
            usageError(`--field takes <key>=<value>, not "${value}".`)
        }

        const key = value.slice(0, at)

        if (Object.hasOwn(fields, key)) {
            usageError(`--field ${key} is given twice.`)
        }

        fields[key] = value.slice(at + 1)
    }

    return fields
}

type Options = Record<string, string | string[] | boolean | undefined>

/** What `release announce` sends: its options, else what GitHub Actions says about the run. */
function announcementOf(values: Options, env: Record<string, string | undefined>): ReleaseAnnouncement {
    const option = (name: string) => values[name] as string | undefined
    const github = env.GITHUB_ACTIONS === 'true'
    const tag = option('tag') ?? (github && env.GITHUB_REF_TYPE === 'tag' ? env.GITHUB_REF_NAME : undefined)

    if (!tag) {
        usageError('release announce needs --tag (on GitHub Actions, a tag push gives it).')
    }

    const status = option('status')

    if (status !== undefined && !ANNOUNCE_STATUSES.includes(status as AnnounceStatus)) {
        usageError('--status must be building, ready or failed.')
    }

    const attemptText = option('attempt') ?? (github ? env.GITHUB_RUN_ATTEMPT : undefined)

    if (attemptText !== undefined && !/^[1-9]\d{0,9}$/.test(attemptText)) {
        usageError(`--attempt must be a whole number from 1, not "${attemptText}".`)
    }

    const runUrl =
        github && env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
            ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
            : undefined
    const commit = option('commit') ?? (github ? env.GITHUB_SHA : undefined)
    const ref = option('ref') ?? (github ? env.GITHUB_REF : undefined)
    const url = option('url') ?? runUrl
    const fields = parseFields(values.field as string[] | undefined)

    return {
        tag,
        ...(option('type') !== undefined && { type: option('type') }),
        ...(commit && { commit }),
        ...(ref && { ref }),
        ...(url && { url }),
        ...(status !== undefined && { status: status as AnnounceStatus }),
        ...(attemptText !== undefined && { attempt: Number(attemptText) }),
        ...(fields && { fields })
    }
}

const OUTCOMES: Record<AnnouncedRelease['outcome'], string> = {
    created: 'announced',
    unchanged: 'already had',
    updated: 'updated',
    status_changed: 'updated',
    reannounced: 're-announced'
}

function describeAnnounced({ outcome, release }: AnnouncedRelease): string {
    const revision = outcome === 'reannounced' ? ` as revision ${release.revision}` : ''

    return `Grant ${OUTCOMES[outcome]} ${release.tag} (${release.type} ${release.version}, ${release.status})${revision}.`
}

async function announce(
    values: Options,
    env: Record<string, string | undefined>,
    io: CliIo,
    sleep: (ms: number) => Promise<void>
): Promise<number> {
    const announcement = announcementOf(values, env)
    const project = (values.project as string | undefined) ?? env.GRANT_PROJECT

    if (!project) {
        usageError('release announce needs --project, or GRANT_PROJECT: the id or slug of the project.')
    }

    if (!env.GRANT_TOKEN) {
        usageError(
            'GRANT_TOKEN is not set. Create a CI token for the project in Grant, under API tokens, and pass it as env GRANT_TOKEN.'
        )
    }

    const target = { baseUrl: env.GRANT_URL ?? '', token: env.GRANT_TOKEN, project }
    let announced: AnnouncedRelease | undefined

    for (let attempt = 1; !announced; attempt++) {
        try {
            announced = await announceRelease(target, announcement, io.fetch)
        } catch (error) {
            if (!isContended(error) || attempt >= FINISH_ATTEMPTS) {
                throw error
            }

            await sleep(1000 * attempt)
        }
    }

    for (const warning of announced.warnings) {
        io.err(`Warning: ${warning.message}.`)
    }

    io.out(describeAnnounced(announced))
    return 0
}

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
                link: { type: 'string', multiple: true },
                project: { type: 'string' },
                tag: { type: 'string' },
                type: { type: 'string' },
                commit: { type: 'string' },
                ref: { type: 'string' },
                url: { type: 'string' },
                attempt: { type: 'string' },
                field: { type: 'string', multiple: true }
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

    if (command !== 'run finish' && command !== 'run event' && command !== 'release announce') {
        io.err(`Unknown command: ${command}. Run "grant --help".`)
        return 2
    }

    const sleep = io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

    if (command === 'release announce') {
        try {
            return await announce(values, env, io, sleep)
        } catch (error) {
            io.err(error instanceof Error ? error.message : String(error))
            return error instanceof GrantApiError && error.code === 'usage' ? 2 : 1
        }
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
