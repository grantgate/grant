// SPDX-License-Identifier: Apache-2.0
// The `grant` command line, as a function so it can be tested without a process (.plan/02, 09 §13).

import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { ANNOUNCE_STATUSES, type AnnounceStatus } from '@grantgate/config-model/enums'
import {
    type AnnouncedRelease,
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
import { validateProjectFile } from './project-validate.ts'

export interface CliIo {
    out(line: string): void
    err(line: string): void
    fetch?: FetchLike
    /** For tests; defaults to a real timer. */
    sleep?: (ms: number) => Promise<void>
}

/**
 * Attempts at `finish` and `event` while Grant answers that it has not confirmed them (503 `run.busy`), or
 * that too many were sent (429).
 */
export const FINISH_ATTEMPTS = 4

/** The longest wait a 429 gets, and the one where it names none: Grant's limits count a minute. */
const MAX_LIMIT_WAIT_SECONDS = 60

/** How long to wait before a callback is sent again, or undefined when sending it again cannot help. */
function resendAfter(error: unknown, attempt: number): number | undefined {
    if (!(error instanceof GrantApiError)) return undefined
    if (error.status === 503 && error.code === 'run.busy') return 1000 * attempt
    // Refused before anything was done, by Grant or by a proxy in front of it. A token that was refused stays
    // refused, however long the wait.
    if (error.status === 429 && error.code !== 'auth.too_many_refusals') {
        return 1000 * Math.min(error.retryAfter ?? MAX_LIMIT_WAIT_SECONDS, MAX_LIMIT_WAIT_SECONDS)
    }

    return undefined
}

/** Sends a callback again while Grant answers that it has not confirmed it, or asks to wait. */
async function whileBusy<T>(send: () => Promise<T>, sleep: (ms: number) => Promise<void>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
        try {
            return await send()
        } catch (error) {
            const wait = resendAfter(error, attempt)

            if (wait === undefined || attempt >= FINISH_ATTEMPTS) {
                throw error
            }

            await sleep(wait)
        }
    }
}

/** Announces another request is writing the same release: sending it again is safe (09 D-09.25). */
const isContended = (error: unknown) =>
    error instanceof GrantApiError && error.status === 503 && error.code === 'release.contended'

/** Each command's own options: one taken by another command is refused, not dropped. */
const COMMAND_OPTIONS: Record<'run finish' | 'run event' | 'release announce', readonly string[]> = {
    'run finish': ['status', 'note', 'link'],
    'run event': ['note', 'link'],
    'release announce': [
        'project',
        'tag',
        'type',
        'commit',
        'ref',
        'status',
        'url',
        'attempt',
        'field',
        'author',
        'change',
        'build-url',
        'set'
    ]
}

/** Core's limit for a run attempt: it fits the database's integer column. */
const MAX_ATTEMPT = 2_147_483_647

/** The body keys `release announce` has options for: `--set` leaves them to those. */
const OWN_KEYS = [
    'tag',
    'type',
    'commit',
    'ref',
    'url',
    'status',
    'attempt',
    'fields',
    'authors',
    'changes',
    'buildUrl'
]
/** The options that are not named as the body key they set. */
const OPTION_OF: Record<string, string> = {
    authors: '--author <name>[=<commits>]',
    changes: '--change <message>',
    buildUrl: '--build-url <url>'
}
/** Keys that would reach an object's prototype rather than become data. */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** How a run gets its context. A step's log shows its env, so that way is named only with the mask. */
const SET_CONTEXT =
    'Declare grant_context under on.workflow_dispatch.inputs and start the run from Grant: the CLI then reads it from the run. To pass it as env GRANT_CONTEXT instead, first mask its token with ::add-mask:: in an earlier step that reads it from $GITHUB_EVENT_PATH, or the log shows it.'

const noContext = (why: string) =>
    new GrantApiError(0, 'grant_context.invalid', `GRANT_CONTEXT is not set, and ${why}`)

/**
 * The grant_context input of a GitHub Actions run, from the file the runner writes its event to. Read from
 * there, no step needs it in its env, which GitHub prints in the step's log. No error holds anything read.
 */
async function eventContext(path: string): Promise<string> {
    let text: string
    try {
        text = await readFile(path, 'utf8')
    } catch (error) {
        const { code = 'unknown error' } = error as NodeJS.ErrnoException
        throw noContext(`the event file at GITHUB_EVENT_PATH cannot be read (${code}). ${SET_CONTEXT}`)
    }
    let input: unknown
    try {
        input = (JSON.parse(text) as { inputs?: { grant_context?: unknown } } | null)?.inputs?.grant_context
    } catch {
        throw noContext(`the event file at GITHUB_EVENT_PATH is not JSON. ${SET_CONTEXT}`)
    }
    if (typeof input !== 'string' || input.trim() === '')
        throw noContext(`this run has no grant_context input. ${SET_CONTEXT}`)
    return input
}

/** A workflow command's value: a line break in it would end the command and start the next line. */
const commandValue = (value: string) =>
    value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')

/**
 * Asks the GitHub runner to keep the run token out of the log from here on. On stderr, which the runner reads
 * commands from too: what keeps the result, as `$(…)` or a redirect to $GITHUB_STEP_SUMMARY does, must not
 * keep the token with it.
 */
function maskToken(context: string, err: CliIo['err']) {
    let token: unknown
    try {
        token = (JSON.parse(context) as { token?: unknown } | null)?.token
    } catch {
        return
    }
    if (typeof token === 'string' && token !== '') err(`::add-mask::${commandValue(token)}`)
}

/** The run context of `run finish` and `run event`: GRANT_CONTEXT, or else the GitHub run's input. */
async function runContext(env: Record<string, string | undefined>, err: CliIo['err']) {
    const set = env.GRANT_CONTEXT
    const raw = !set?.trim() && env.GITHUB_EVENT_PATH ? await eventContext(env.GITHUB_EVENT_PATH) : set
    // Only a GitHub runner reads the command: anywhere else it would print the token.
    if (env.GITHUB_ACTIONS === 'true' && raw) maskToken(raw, err)
    return parseGrantContext(raw)
}

const usage = (version: string) => `grant ${version}

Usage: grant <command> [options]

Commands:
  run finish --status <status> [--note <text>] [--link <label>=<url>]...
                     Report the result of a run. A run whose result comes from its provider
                     or from a person only notes it.
                     <status>: success, failure or cancelled (GitHub's job.status),
                     or succeeded, failed, cancelled.
  run event [--note <text>] [--link <label>=<url>]...
                     Add a note or links to a run while it runs.
                     Both read GRANT_CONTEXT, or else, in GitHub Actions, the grant_context
                     input of the workflow run.
  release announce --tag <tag> [--project <id|slug>] [--type <id>] [--commit <sha>]
                   [--ref <ref>] [--status building|ready|failed] [--url <url>]
                   [--attempt <n>] [--field <key>=<value>]... [--set <path>=<value>]...
                   [--author <name>[=<commits>]]... [--change <message>]... [--build-url <url>]
                     --author names one author of the release, with their number of commits.
                     --change is one change in the release, by its message, newest first. Leave it out on a
                     re-run of CI, which can list other changes for the same commit.
                     --set puts a value elsewhere in the body, for a field read from there.
                     Announce a release. Reads GRANT_URL, GRANT_TOKEN (a project CI token)
                     and GRANT_PROJECT. On GitHub Actions, on the push of a tag, the tag,
                     its commit, its ref and the run URL come from the run.
                     Elsewhere, pass --commit so Grant knows which build it is.

  project validate <file.json>
                     Check a project document or export locally. No credentials required.

Commands planned for Phase 1: project export, project import.

API base path: ${API_BASE_PATH}`

function usageError(message: string): never {
    throw new GrantApiError(0, 'usage', message)
}

/** Each `--change` is one change: of a value of several lines the server would keep only the first. */
function parseChanges(values: readonly string[] | undefined) {
    return values?.map((message) => {
        if (/[\n\r\u2028\u2029]/.test(message.trim()))
            usageError(
                '--change takes one change on one line: repeat --change for each, as in --change "Fix the cart" --change "Bump".'
            )

        return { message }
    })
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

        if (UNSAFE_KEYS.has(key)) {
            usageError(`--field ${key} cannot be a field key.`)
        }

        if (Object.hasOwn(fields, key)) {
            usageError(`--field ${key} is given twice.`)
        }

        fields[key] = value.slice(at + 1)
    }

    return fields
}

/** `--author <name>[=<commits>]`, each author once: two of one name would read as two people. */
function parseAuthors(values: string[] | undefined): ReleaseAnnouncement['authors'] {
    if (!values || values.length === 0) {
        return undefined
    }

    const authors: NonNullable<ReleaseAnnouncement['authors']> = []

    for (const value of values) {
        const at = value.lastIndexOf('=')
        const name = (at < 0 ? value : value.slice(0, at)).trim()
        const commits = at < 0 ? undefined : value.slice(at + 1)

        if (name === '' || (commits !== undefined && !/^\d{1,6}$/.test(commits))) {
            usageError(`--author takes <name> or <name>=<commits>, not "${value}".`)
        }

        if (authors.some((author) => author.name === name)) {
            usageError(`--author ${name} is given twice: name each author once, as <name>=<commits>.`)
        }

        authors.push({ name, ...(commits !== undefined && { commits: Number(commits) }) })
    }

    return authors
}

/**
 * `--set path=value`: a value anywhere else in the body, for a field whose `from` reads it there
 * (`--set artifact.url=https://…`). Each path is set once, and none sits inside another.
 */
function parseSets(values: string[] | undefined): Record<string, unknown> {
    const body: Record<string, unknown> = {}

    for (const value of values ?? []) {
        const at = value.indexOf('=')
        const path = at > 0 ? value.slice(0, at).split('.') : []

        if (path.length === 0 || path.some((segment) => segment === '')) {
            usageError(`--set takes <path>=<value>, such as artifact.url=https://…, not "${value}".`)
        }

        const [first] = path as [string, ...string[]]

        if (OWN_KEYS.includes(first)) {
            usageError(
                first === 'fields'
                    ? `Set fields with --field <key>=<value>, not --set ${value.slice(0, at)}.`
                    : `Set ${first} with ${OPTION_OF[first] ?? `--${first}`}, not --set.`
            )
        }

        const unsafe = path.find((segment) => UNSAFE_KEYS.has(segment))

        if (unsafe) {
            usageError(`--set cannot use ${unsafe} in a path.`)
        }

        let node = body

        for (const [index, segment] of path.entries()) {
            const last = index === path.length - 1
            const existing = node[segment]

            if (last ? existing !== undefined : existing !== undefined && typeof existing !== 'object') {
                usageError(`--set ${path.slice(0, index + 1).join('.')} is given twice.`)
            }

            if (last) {
                node[segment] = value.slice(at + 1)
            } else {
                node[segment] ??= {}
                node = node[segment] as Record<string, unknown>
            }
        }
    }

    return body
}

type Options = Record<string, string | string[] | boolean | undefined>

/** What `release announce` sends: its options, else what GitHub Actions says about the run. */
function announcementOf(values: Options, env: Record<string, string | undefined>): ReleaseAnnouncement {
    const option = (name: string) => values[name] as string | undefined
    const github = env.GITHUB_ACTIONS === 'true'
    const pushedTag = github && env.GITHUB_REF_TYPE === 'tag' ? env.GITHUB_REF_NAME : undefined
    const tag = option('tag') ?? pushedTag

    if (!tag) {
        usageError('release announce needs --tag (on GitHub Actions, a tag push gives it).')
    }

    const status = option('status')

    if (status !== undefined && !ANNOUNCE_STATUSES.includes(status as AnnounceStatus)) {
        usageError('--status must be building, ready or failed.')
    }

    // Only when asked for: GITHUB_RUN_ATTEMPT counts re-runs of one workflow run, but Grant compares it with
    // every announce of the commit, so another workflow's first attempt would read as an older result.
    const attemptText = option('attempt')

    if (
        attemptText !== undefined &&
        !(/^[1-9]\d{0,9}$/.test(attemptText) && Number(attemptText) <= MAX_ATTEMPT)
    ) {
        usageError(`--attempt must be a whole number from 1 to ${MAX_ATTEMPT}, not "${attemptText}".`)
    }

    // Grant takes only https links; a plain-http server's run page is left out rather than refused.
    const runUrl =
        github && env.GITHUB_SERVER_URL?.startsWith('https://') && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
            ? `${env.GITHUB_SERVER_URL.replace(/\/+$/, '')}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
            : undefined
    // The run's commit and ref are the tag's only when the run is the push of that tag: a scheduled or
    // workflow_run build of another tag runs on another commit, and sending it would make a new build.
    const fromRun = pushedTag !== undefined && pushedTag === tag
    const commit = option('commit') ?? (fromRun ? env.GITHUB_SHA : undefined)
    const ref = option('ref') ?? (fromRun ? env.GITHUB_REF : undefined)
    // Like the commit: this run's page is the release's build only when this run pushed its tag.
    const url = option('url') ?? (fromRun ? runUrl : undefined)
    const fields = parseFields(values.field as string[] | undefined)
    const authors = parseAuthors(values.author as string[] | undefined)
    const changes = parseChanges(values.change as string[] | undefined)
    const buildUrl = option('build-url')

    return {
        ...parseSets(values.set as string[] | undefined),
        tag,
        ...(option('type') !== undefined && { type: option('type') }),
        ...(commit && { commit }),
        ...(ref && { ref }),
        ...(url && { url }),
        ...(status !== undefined && { status: status as AnnounceStatus }),
        ...(attemptText !== undefined && { attempt: Number(attemptText) }),
        ...(fields && { fields }),
        ...(authors && { authors }),
        ...(changes && { changes }),
        ...(buildUrl && { buildUrl })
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

    // An outcome a newer Grant added is shown as it is.
    const did = (OUTCOMES as Record<string, string | undefined>)[outcome] ?? outcome

    return `Grant ${did} ${release.tag} (${release.type} ${release.version}, ${release.status})${revision}.`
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
                field: { type: 'string', multiple: true },
                author: { type: 'string', multiple: true },
                change: { type: 'string', multiple: true },
                'build-url': { type: 'string' },
                set: { type: 'string', multiple: true }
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

    if (positionals[0] === 'project' && positionals[1] === 'validate') {
        const path = positionals[2]
        if (positionals.length !== 3 || !path || Object.keys(values).length) {
            io.err('Usage: grant project validate <file.json>')
            return 2
        }
        return validateProjectFile(path, io)
    }

    if (command !== 'run finish' && command !== 'run event' && command !== 'release announce') {
        io.err(`Unknown command: ${command}. Run "grant --help".`)
        return 2
    }

    const foreign = Object.keys(values).filter(
        (name) => name !== 'version' && name !== 'help' && !COMMAND_OPTIONS[command].includes(name)
    )

    if (foreign.length > 0) {
        io.err(
            `${command} does not take ${foreign.map((name) => `--${name}`).join(', ')}. Run "grant --help".`
        )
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

    const status = command === 'run finish' ? toRunResultStatus(values.status ?? '') : undefined
    if (command === 'run finish' && !status) {
        io.err('--status must be success, failure or cancelled (or succeeded, failed, cancelled).')
        return 2
    }

    try {
        const context = await runContext(env, io.err)
        const links = parseLinks(values.link)
        const details = {
            ...(values.note !== undefined && { note: values.note }),
            ...(links && { links })
        }

        if (status !== undefined) {
            // A busy answer means the result was not confirmed. Sending it again is safe: a recorded result is
            // kept, and the resend then answers 409, handled below.
            const run = await whileBusy(
                () => reportRunFinish(context, { status, ...details }, io.fetch),
                sleep
            )

            io.out(`Grant recorded run #${run.number} as ${run.status}.`)
            return 0
        }

        if (!details.note && !details.links) {
            io.err('run event needs --note or --link.')
            return 2
        }

        // Sent again like a result: a line that may show twice is better than one that is lost.
        const run = await whileBusy(() => reportRunEvent(context, details, io.fetch), sleep)

        io.out(`Grant added the event to run #${run.number}.`)
        return 0
    } catch (error) {
        if (
            error instanceof GrantApiError &&
            error.status === 409 &&
            error.code === 'run.invalid_transition'
        ) {
            if (command === 'run finish') {
                // The report did not end the run: it takes its result from its provider or a person, or it
                // had ended already. Not this step's failure. The message says which.
                io.err(`Grant did not end the run: ${error.message}`)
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
