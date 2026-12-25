// SPDX-License-Identifier: Apache-2.0
// The lists the dashboard offers instead of typing (.plan/11 §17.8): the repositories of the App's
// installations, and one repository's workflows, branches and tags. Every name here is GitHub's, so it is
// untrusted: cleaned and capped, and never logged.

import {
    type ConnectorContext,
    ConnectorError,
    LOOKUP_TIMEOUT_MS,
    type LookupItem,
    type LookupManifest,
    type LookupResult
} from '@grantgate/connector-sdk'
import {
    GitHubClient,
    githubError,
    holdsRepositories,
    INCOMPLETE,
    type Permissions,
    splitRepo,
    unusableAnswer
} from './client.ts'

export const GITHUB_LOOKUPS: readonly LookupManifest[] = [
    { resource: 'repos' },
    { resource: 'workflows', params: ['repo'] },
    { resource: 'branches', params: ['repo'] },
    { resource: 'tags', params: ['repo'] }
]

const PER_PAGE = 100
/** Requests of one lookup, the ways to its tokens included: what is not read by then is left out. */
const MAX_REQUESTS = 30
/** Nor is a request started later than this: the last one still has time before the caller stops waiting. */
const READ_FOR_MS = LOOKUP_TIMEOUT_MS - 8_000
const MAX_INSTALLATIONS = 20
const MAX_REPOS = 1000
/** Of one repository's workflows, branches or tags. */
const MAX_NAMES = 500
/** A page of 100 repositories can pass SafeFetch's 1 MiB. */
const REPOS_PAGE_BYTES = 4 * 1024 * 1024
const MAX_VALUE = 255
const MAX_TEXT = 200
const WORKFLOWS = '.github/workflows/'

type Entry = Record<string, unknown>

/** Whether the lookup may still send this many requests, and has the time for them. */
type Room = (requests: number) => boolean

const isEntry = (value: unknown): value is Entry => typeof value === 'object' && value !== null

/** Control characters, and the marks that make text read in another order than it is stored. */
const UNPRINTABLE = /[\p{Cc}\p{Bidi_Control}]/gu

const shown = (text: unknown) =>
    typeof text === 'string'
        ? Array.from(text.replace(UNPRINTABLE, '').trim()).slice(0, MAX_TEXT).join('')
        : ''

/**
 * An entry to choose, or undefined where its value cannot be shown and stored as it is: cut, it would name
 * another, and with `{{` it would be read as a template.
 */
function item(value: unknown, { name, about }: { name?: unknown; about?: string | undefined } = {}) {
    if (
        typeof value !== 'string' ||
        value === '' ||
        value.length > MAX_VALUE ||
        value.search(UNPRINTABLE) !== -1 ||
        value.includes('{{')
    ) {
        return undefined
    }

    const description = shown(about)

    // Only a name that is not the value, such as a workflow's, is cleaned and cut.
    return { value, label: shown(name) || value, ...(description && { description }) }
}

function result(found: (LookupItem | undefined)[], more: boolean): LookupResult {
    const items = found.filter((each) => each !== undefined)

    return { items, incomplete: more || items.length < found.length }
}

/** One page of a list, and whether another follows. */
interface Page {
    found: unknown[]
    next: boolean
}

/** The list an answer holds, itself or under `key`. */
async function pageOf(response: Response, operation: string, key?: string): Promise<Page> {
    let answer: unknown

    try {
        answer = await response.json()
    } catch (error) {
        throw unusableAnswer(operation, 'an answer that is not JSON', response.status, { cause: error })
    }

    const found = key === undefined ? answer : (answer as Entry | null)?.[key]

    if (!Array.isArray(found)) throw unusableAnswer(operation, INCOMPLETE, response.status)

    const link = response.headers.get('link')

    // A short page need not be the last one. Only where nothing says does a full page stand for more.
    return { found, next: link === null ? found.length >= PER_PAGE : link.includes('rel="next"') }
}

/**
 * The entries of a list that are `offered`, page by page, until the last one, `max` of them or `room` runs out.
 * `more` says that there may be others. The pages are numbered here: no address is taken from an answer.
 */
async function readPages(
    read: (page: number) => Promise<Page>,
    max: number,
    room: Room,
    offered: (entry: Entry) => boolean = () => true
) {
    const entries: Entry[] = []

    for (let page = 1; entries.length < max && room(1); page += 1) {
        const { found, next } = await read(page)
        entries.push(...found.filter(isEntry).filter(offered))

        if (!next) return { entries: entries.slice(0, max), more: entries.length > max }
    }

    return { entries: entries.slice(0, max), more: true }
}

/** What GitHub's refusal of an installation token means: it was revoked, and is forgotten by now. */
async function revoked(response: Response, operation: string, now: Date) {
    const refused = await githubError(response, operation, {
        now,
        message: 'GitHub refused the installation token.',
        hint: 'Try again: Grant asks for a new one.'
    })

    return refused.amended({ retryable: true })
}

/** What may stand between Grant and a list it holds a token for. */
const BARRED =
    'Check that the organization’s IP allow list lets the Grant server through, and that the App’s installation is not suspended.'

/** GitHub counts each installation’s hourly limit apart: one that is used up stops nothing else. */
const ofInstallation = (error: ConnectorError, { headers }: Response) =>
    error.code === 'rate_limited' &&
    !headers.has('retry-after') &&
    headers.get('x-ratelimit-remaining') === '0'
        ? error.amended({ rateLimitScope: 'account' })
        : error

/** A refusal of what the account allows: not GitHub’s limits, nor its health. */
const refusesAccount = (error: ConnectorError) =>
    error.code !== 'rate_limited' && [403, 404, 422].includes(error.options.providerStatus ?? 0)

/** Neither an archived repository nor a disabled one runs a workflow. */
const runsWorkflows = (repo: Entry) => repo.archived !== true && repo.disabled !== true

/** GitHub’s limit on the App, or for doing too much at once: asking about another account is no help. */
const limitsAll = (error: ConnectorError) =>
    error.code === 'rate_limited' && error.options.rateLimitScope !== 'account'

/** A token for a whole installation, to read which repositories it has and no more. */
const ACCOUNT_TOKEN: Permissions = { metadata: 'read' }
const LISTING_REPOS = 'Listing an installation’s repositories'

/** The page to read next of one installation’s repositories, with its token once it has one. */
interface Account {
    id: number
    page: number
    token?: string
}

/** That page, and the token that read it. */
async function accountPage(
    ctx: ConnectorContext,
    client: GitHubClient,
    { id, page, token }: Account,
    room: Room
): Promise<Page & { token: string }> {
    const ask = async (token: string) => ({
        token,
        response: await client.request(`/installation/repositories?per_page=${PER_PAGE}&page=${page}`, {
            operation: LISTING_REPOS,
            token,
            maxResponseBytes: REPOS_PAGE_BYTES
        })
    })
    let answered = await ask(token ?? (await client.accountToken(id, ACCOUNT_TOKEN)))

    // Revoked since it was issued: a new one is asked for, once.
    if (answered.response.status === 401) {
        await client.forgetAccountToken(id, ACCOUNT_TOKEN)
        if (room(2)) answered = await ask(await client.accountToken(id, ACCOUNT_TOKEN))
    }

    const { response } = answered

    if (!response.ok) {
        const now = ctx.clock.now()

        if (response.status === 401) {
            await client.forgetAccountToken(id, ACCOUNT_TOKEN)
            throw await revoked(response, LISTING_REPOS, now)
        }

        const hint = response.status === 403 ? { hint: BARRED } : {}

        throw ofInstallation(await githubError(response, LISTING_REPOS, { now, ...hint }), response)
    }

    return { ...(await pageOf(response, LISTING_REPOS, 'repositories')), token: answered.token }
}

async function repositories(ctx: ConnectorContext, client: GitHubClient, room: Room): Promise<LookupResult> {
    const listing = 'Listing the GitHub App installations'
    const working = await readPages(
        async (page) =>
            pageOf(
                await client.asApp(`/app/installations?per_page=${PER_PAGE}&page=${page}`, listing),
                listing
            ),
        MAX_INSTALLATIONS,
        room,
        (each) => typeof each.id === 'number' && each.suspended_at == null && holdsRepositories(each)
    )
    const queue: Account[] = working.entries.map(({ id }) => ({ id: id as number, page: 1 }))
    let more = working.more
    const repos: Entry[] = []
    let accounts = 0
    let refusal: ConnectorError | undefined

    // A further page joins the end: every account gets its first page before any gets its second, so that
    // one with very many, such as a stranger’s where the App is public, does not leave the others out.
    for (let account = queue.shift(); account; account = queue.shift()) {
        // A first page needs its token too.
        if (repos.length >= MAX_REPOS || !room(account.page === 1 ? 2 : 1)) {
            more = true
            break
        }

        try {
            const { found, next, token } = await accountPage(ctx, client, account, room)

            if (account.page === 1) accounts += 1
            repos.push(...found.filter(isEntry).filter(runsWorkflows))
            if (next) queue.push({ id: account.id, page: account.page + 1, token })
        } catch (error) {
            // What goes wrong for one account leaves the others to be read.
            if (!(error instanceof ConnectorError) || limitsAll(error)) throw error

            refusal ??= error
            more = true
            ctx.log.debug('An installation’s repositories were not read', {
                installationId: account.id,
                code: error.code,
                status: error.options.providerStatus
            })
        }
    }

    // With no account read there is nothing to show but why.
    if (refusal && accounts === 0) throw refusal

    more ||= repos.length > MAX_REPOS

    const found = repos.slice(0, MAX_REPOS).map((repo) =>
        item(typeof repo.full_name === 'string' && splitRepo(repo.full_name) ? repo.full_name : undefined, {
            about: [
                repo.private === true && 'private',
                typeof repo.default_branch === 'string' && `default branch ${repo.default_branch}`
            ]
                .filter(Boolean)
                .join(', ')
        })
    )
    const { items, incomplete } = result(found, more)

    return { items: items.sort((a, b) => a.value.localeCompare(b.value, 'en')), incomplete }
}

/** The file a workflow is dispatched by, for one of the repository's own. */
const workflowFile = (path: unknown) => {
    const file = typeof path === 'string' && path.startsWith(WORKFLOWS) ? path.slice(WORKFLOWS.length) : ''

    return file && !file.includes('/') ? file : undefined
}

interface RepoList {
    permissions: Permissions
    /** The permission as the App's settings name it. */
    needs: string
    path: string
    key?: string
    offered?: (entry: Entry) => boolean
    item: (entry: Entry) => LookupItem | undefined
}

const REPO_LISTS: Record<string, RepoList> = {
    workflows: {
        permissions: { actions: 'read' },
        needs: 'Actions: Read-only',
        path: 'actions/workflows',
        key: 'workflows',
        // Whether it takes `workflow_dispatch` is only in the file, which is not read.
        offered: (each) => each.state === 'active' && workflowFile(each.path) !== undefined,
        item: (each) => item(workflowFile(each.path), { name: each.name, about: String(each.path) })
    },
    branches: {
        permissions: { contents: 'read' },
        needs: 'Contents: Read-only',
        path: 'branches',
        item: (each) => item(each.name, { about: each.protected === true ? 'protected' : undefined })
    },
    tags: {
        permissions: { metadata: 'read' },
        needs: 'Metadata: Read-only',
        path: 'tags',
        item: (each) => item(each.name)
    }
}

async function repositoryList(
    ctx: ConnectorContext,
    client: GitHubClient,
    resource: string,
    list: RepoList,
    repo: string,
    room: Room
): Promise<LookupResult> {
    const operation = `Listing a repository’s ${resource}`
    let token: string

    try {
        token = await client.installationToken(repo, list.permissions)
    } catch (error) {
        // GitHub issues none where the App was not given the permission.
        if (!(error instanceof ConnectorError) || !refusesAccount(error) || error.code === 'not_found') {
            throw error
        }

        throw error.amended(
            {
                hint: `Give the App ${list.needs} in its settings and have an owner of the account approve it. Check too that the repository is in the installation, and that the installation is not suspended.`
            },
            `The GitHub App may not list the ${resource} of ${repo}.`
        )
    }

    const refusal = async (response: Response) => {
        const now = ctx.clock.now()

        if (response.status === 401) {
            await client.forgetToken(repo, list.permissions)
            return revoked(response, operation, now)
        }

        // The token has the permission: what refuses it now is something else.
        if (response.status === 403) {
            return githubError(response, operation, {
                now,
                message: `GitHub refused to list the ${resource} of ${repo}.`,
                hint: BARRED
            })
        }

        if (response.status === 404) {
            return githubError(response, operation, {
                now,
                message: `GitHub found no ${resource} to list in ${repo}.`,
                hint: 'Check that the repository is still in the App installation.'
            })
        }

        return githubError(response, operation, { now })
    }

    const read = await readPages(
        async (page) => {
            const response = await client.request(
                `/repos/${repo}/${list.path}?per_page=${PER_PAGE}&page=${page}`,
                { operation, token }
            )

            // The token is the installation's, and so is the limit it is counted against.
            if (!response.ok) throw ofInstallation(await refusal(response), response)

            return pageOf(response, operation, list.key)
        },
        MAX_NAMES,
        room,
        list.offered
    )

    return result(read.entries.map(list.item), read.more)
}

const refused = (message: string) =>
    new ConnectorError('invalid_request', message, { retryable: false, sentToProvider: 'no' })

export async function githubLookup(
    ctx: ConnectorContext,
    resource: string,
    params: Readonly<Record<string, string>>
): Promise<LookupResult> {
    let sent = 0
    const client = new GitHubClient({
        ...ctx,
        http: (input, init) => {
            sent += 1
            return ctx.http(input, init)
        }
    })
    const began = ctx.clock.now().getTime()
    const room: Room = (requests) =>
        sent + requests <= MAX_REQUESTS && ctx.clock.now().getTime() - began < READ_FOR_MS

    if (resource === 'repos') return repositories(ctx, client, room)

    const list = Object.hasOwn(REPO_LISTS, resource) ? REPO_LISTS[resource] : undefined

    if (!list) throw refused('GitHub connections offer no such list.')

    const { repo = '' } = params

    // Only a name can be asked about, so no other path of the API can be reached through it.
    if (!splitRepo(repo)) throw refused('Choose the repository as owner/name.')

    return repositoryList(ctx, client, resource, list, repo, room)
}
