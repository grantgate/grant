// SPDX-License-Identifier: Apache-2.0
// GitHub App authentication and REST calls (.plan/11 §17.3). App JWTs and installation tokens are cached
// in ctx.kv; nothing here is persisted.

import { type ConnectorContext, ConnectorError, joined, said, type Words } from '@grantgate/connector-sdk'

/** GitHub itself: any other address is a GitHub Enterprise Server. */
export const PUBLIC_API = 'https://api.github.com'

export interface GitHubConfig {
    apiUrl: string
    webUrl: string
    clientId: string
}

export type Permissions = Readonly<Record<string, 'read' | 'write'>>

const API_VERSION = '2022-11-28'
const JWT_TTL_SECONDS = 480
const INSTALLATION_TTL_SECONDS = 3600
const TOKEN_TTL_SECONDS = 55 * 60

const invalid = ({ message, hint, words }: { message: string; hint?: string; words: Words }) =>
    new ConnectorError('invalid_request', message, {
        retryable: false,
        sentToProvider: 'no',
        words,
        ...(hint && { hint })
    })

/** What was being done at GitHub: as the English says it, and what names it. */
export interface Operation {
    text: string
    of:
        | 'installation'
        | 'token'
        | 'start'
        | 'branch'
        | 'run'
        | 'cancel'
        | 'search'
        | 'installations'
        | 'repositories'
        | 'list'
        | 'workflow'
        | 'sign_in'
    /** The workflow file, or the run's id. */
    name?: string
    repo?: string
}

const INSTALLATION: Operation = { text: 'Finding the GitHub App installation', of: 'installation' }
const TOKEN: Operation = { text: 'Requesting a GitHub installation token', of: 'token' }

const textOf = (operation: Operation | string) => (typeof operation === 'string' ? operation : operation.text)
const paramsOf = ({ of, name = '', repo = '' }: Operation) => ({ of, name, repo })

export function parseConnectionConfig(config: unknown): GitHubConfig {
    const { apiUrl, webUrl, clientId } = (config ?? {}) as Record<string, unknown>

    if (typeof clientId !== 'string' || clientId === '') {
        throw invalid(
            said('github.no_client_id', {
                message: 'The GitHub connection has no client ID.',
                hint: 'Copy the Client ID from the GitHub App settings.'
            })
        )
    }

    for (const [name, value] of [
        ['apiUrl', apiUrl],
        ['webUrl', webUrl]
    ] as const) {
        if (value !== undefined && (typeof value !== 'string' || !/^https:\/\//.test(value))) {
            const message = `The GitHub connection's ${name} must be an https:// URL.`

            throw invalid(said('github.not_https', { params: { name }, message }))
        }
    }

    return {
        apiUrl: ((apiUrl as string | undefined) ?? PUBLIC_API).replace(/\/+$/, ''),
        webUrl: ((webUrl as string | undefined) ?? 'https://github.com').replace(/\/+$/, ''),
        clientId
    }
}

/**
 * `owner/name`, both in GitHub's allowed characters. An owner holds `_` where it is a managed user of an
 * enterprise, such as `mona-cat_octo`.
 */
export function splitRepo(repo: string): { owner: string; name: string } | undefined {
    const match = /^([A-Za-z0-9](?:[A-Za-z0-9_-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/.exec(repo)

    return match && match[2] !== '.' && match[2] !== '..'
        ? { owner: match[1] as string, name: match[2] as string }
        : undefined
}

/**
 * Whether an installation has repositories. One on an enterprise account is given none, whatever the App asks
 * for ("Installing a GitHub App on your enterprise": only enterprise permissions are granted). One that does
 * carry Actions is treated like any other.
 */
export const holdsRepositories = ({
    target_type,
    permissions
}: {
    target_type?: unknown
    permissions?: unknown
}) =>
    target_type !== 'Enterprise' ||
    (typeof permissions === 'object' && permissions !== null && 'actions' in permissions)

const scopeOf = (permissions: Permissions) =>
    Object.entries(permissions)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, level]) => `${name}=${level}`)
        .join(',')

export interface RequestOptions {
    method?: string
    redirect?: RequestRedirect
    body?: unknown
    operation: string
    token: string
    /** For a list too long for SafeFetch's usual cap. */
    maxResponseBytes?: number
}

interface AnswerContext {
    /** `unknown` only for the answer to a request that acts; reading again is safe. */
    sentToProvider?: 'yes' | 'unknown'
    hint?: { hint: string; words: Words }
    cause?: unknown
}

const CHECK_API_URL = said('github.check_api_url', {
    hint: 'Check that the connection’s API URL reaches GitHub directly, not a proxy or sign-in page.'
})

/** An answer Grant cannot use, said without quoting any of it. */
export const unusableAnswer = (
    operation: Operation | string,
    what: string,
    status: number,
    { sentToProvider = 'yes', hint = CHECK_API_URL, cause }: AnswerContext = {}
) => {
    const message = `${textOf(operation)} got ${what}.`
    const answer = what === INCOMPLETE ? 'incomplete' : 'not_json'
    const named =
        typeof operation === 'string'
            ? undefined
            : said('github.unusable', { params: { ...paramsOf(operation), answer }, message }).words
    const { words } = joined([{ message, words: named }], [hint])

    return new ConnectorError(
        'unknown',
        message,
        { retryable: true, sentToProvider, providerStatus: status, hint: hint.hint, ...(words && { words }) },
        cause
    )
}

export const INCOMPLETE = 'an answer without what Grant needs from it'

/**
 * A JSON answer of GitHub's that holds what is read of it (`complete`). What stands in for one, such as a
 * proxy's page, is never quoted: the parser's message quotes its start, so it is only the cause.
 */
export async function jsonOf<T>(
    response: Response,
    operation: Operation | string,
    complete: (answer: Partial<T>) => boolean,
    context: Omit<AnswerContext, 'cause'> = {}
): Promise<T> {
    let answer: unknown

    try {
        answer = await response.json()
    } catch (error) {
        throw unusableAnswer(operation, 'an answer that is not JSON', response.status, {
            ...context,
            cause: error
        })
    }

    if (
        typeof answer !== 'object' ||
        answer === null ||
        Array.isArray(answer) ||
        !complete(answer as Partial<T>)
    ) {
        throw unusableAnswer(operation, INCOMPLETE, response.status, context)
    }

    return answer as T
}

/** The least and the most waited for a primary rate limit to reset. */
const SHORTEST_RESET_WAIT_MS = 10_000
const LONGEST_RESET_WAIT_MS = 60 * 60_000

/**
 * `ConnectorError.fromResponse` as GitHub answers. Its primary rate limit sends no `Retry-After`: with nothing
 * left of it, `x-ratelimit-reset` says when it starts over, in seconds since 1970. That is GitHub's clock, so
 * the wait is measured from the answer's own `Date`: Grant's clock, ahead of it, would ask again too soon.
 * The bounds hold where one clock stands in for the other.
 */
export async function githubError(
    response: Response,
    operation: Operation | string,
    override: { message?: string; hint?: string; words?: Words; now: Date }
): Promise<ConnectorError> {
    const { status } = response
    const failed =
        typeof operation === 'string'
            ? undefined
            : said('github.failed', {
                  params: { ...paramsOf(operation), status },
                  message: `${operation.text} failed: the provider answered HTTP ${status}.`
              }).words
    const error = await ConnectorError.fromResponse(response, textOf(operation), {
        ...override,
        ...(failed && { failed }),
        rateLimitOnRetryAfter: true
    })
    const { headers } = response
    const reset = headers.get('x-ratelimit-reset') ?? ''
    const spent =
        error.code === 'rate_limited' &&
        !headers.has('retry-after') &&
        headers.get('x-ratelimit-remaining') === '0' &&
        /^\d+$/.test(reset)

    if (!spent) return error

    const answered = Date.parse(headers.get('date') ?? '')
    const wait = Number(reset) * 1000 - (Number.isNaN(answered) ? override.now.getTime() : answered)

    return error.amended({
        retryAfterMs: Math.min(Math.max(wait, SHORTEST_RESET_WAIT_MS), LONGEST_RESET_WAIT_MS)
    })
}

/** A value, and whether it was read from the cache, where it may have outlived what it stood for. */
interface Kept<T> {
    value: T
    cached: boolean
}

/**
 * What was refused had been kept from an earlier call and is dropped now, so the next call, which gets it anew,
 * may well work. GitHub did nothing but refuse, and nothing has been sent: this is only the way to a token.
 */
const stale = (error: ConnectorError) => {
    const dropped = said('github.stale', {
        hint: 'Grant had kept this from earlier and has dropped it, so a new try may work. If not:'
    })
    const then = { hint: error.options.hint, words: error.options.words }
    const { hint, words } = joined([], [dropped, then])

    return error.amended({ retryable: true, sentToProvider: 'no', hint, ...(words && { words }) })
}

const refusedCredentials = () =>
    said('github.app_refused', {
        message: 'GitHub refused the App credentials.',
        hint: 'Check the App’s Client ID and paste a current private key from the App settings.'
    })

export class GitHubClient {
    readonly config: GitHubConfig
    readonly #ctx: ConnectorContext

    constructor(ctx: ConnectorContext) {
        this.#ctx = ctx
        this.config = parseConnectionConfig(ctx.connection.config)
    }

    #key(...parts: (string | number)[]) {
        return ['github', this.#ctx.connection.id, ...parts].join(':')
    }

    /** A request as `request` hands it over: what is sent, and what a preview shows. */
    requestOf(
        path: string,
        { method = 'GET', body, token }: Pick<RequestOptions, 'method' | 'body' | 'token'>
    ) {
        return {
            url: `${this.config.apiUrl}${path}`,
            method,
            headers: {
                accept: 'application/vnd.github+json',
                authorization: `Bearer ${token}`,
                'x-github-api-version': API_VERSION,
                ...(body !== undefined && { 'content-type': 'application/json' })
            },
            ...(body !== undefined && { body: JSON.stringify(body) })
        }
    }

    request(
        path: string,
        { operation, redirect, maxResponseBytes, ...options }: RequestOptions
    ): Promise<Response> {
        const { url, ...sent } = this.requestOf(path, options)

        return this.#ctx.http(url, {
            ...sent,
            operation,
            ...(redirect !== undefined && { redirect }),
            ...(maxResponseBytes !== undefined && { maxResponseBytes }),
            signal: this.#ctx.signal
        })
    }

    /**
     * RS256, `iss` = client id, issued 60 s in the past against clock drift, valid 9 minutes. `fresh` signs a
     * new one with the key stored now, as a test must: a cached one may come from a key since replaced.
     */
    async appJwt({ fresh = false }: { fresh?: boolean } = {}): Promise<string> {
        return (await this.#appJwt(fresh)).value
    }

    async #appJwt(fresh = false): Promise<Kept<string>> {
        const key = this.#key('jwt')
        const cached = fresh ? undefined : await this.#ctx.kv.get<string>(key)

        if (cached) {
            return { value: cached, cached: true }
        }

        const pem = this.#ctx.crypto.normalizePrivateKey(
            await this.#ctx.secrets.get('PRIVATE_KEY'),
            'PRIVATE_KEY'
        )
        const now = Math.floor(this.#ctx.clock.now().getTime() / 1000)
        const jwt = await this.#ctx.crypto.signJwtRs256(
            { iat: now - 60, exp: now + 540, iss: this.config.clientId },
            pem
        )

        await this.#ctx.kv.set(key, jwt, JWT_TTL_SECONDS)
        return { value: jwt, cached: false }
    }

    /** `kept` says which of what was sent came from the cache. */
    async #appError(
        response: Response,
        operation: Operation,
        repo: string,
        kept: { jwt: boolean; installation?: boolean }
    ): Promise<ConnectorError> {
        if (response.status === 401) {
            // The key or client id changed: forget the JWT so the next call signs a new one.
            await this.#ctx.kv.delete(this.#key('jwt'))
            const refused = await githubError(response, operation, {
                now: this.#ctx.clock.now(),
                ...refusedCredentials()
            })

            return kept.jwt ? stale(refused) : refused
        }

        if (response.status === 404) {
            const missing = await githubError(response, operation, {
                now: this.#ctx.clock.now(),
                ...said('github.not_installed', {
                    params: { repo },
                    message: `The GitHub App is not installed on ${repo}.`,
                    hint: 'Add the repository to the App installation.'
                })
            })

            return kept.installation ? stale(missing) : missing
        }

        return githubError(response, operation, { now: this.#ctx.clock.now() })
    }

    async #installation(repo: string, appJwt: () => Promise<Kept<string>>): Promise<Kept<number>> {
        const key = this.#key('installation', repo)
        const cached = await this.#ctx.kv.get<number>(key)

        if (cached !== undefined) {
            return { value: cached, cached: true }
        }

        const operation = INSTALLATION
        const jwt = await appJwt()
        const response = await this.request(`/repos/${repo}/installation`, {
            operation: operation.text,
            token: jwt.value
        })

        if (!response.ok) {
            throw await this.#appError(response, operation, repo, { jwt: jwt.cached })
        }

        const { id } = await jsonOf<{ id: number }>(
            response,
            operation,
            (installation) => typeof installation.id === 'number'
        )

        await this.#ctx.kv.set(key, id, INSTALLATION_TTL_SECONDS)
        return { value: id, cached: false }
    }

    /** A token limited to one repository and the permissions the operation needs. */
    async installationToken(repo: string, permissions: Permissions): Promise<string> {
        const scope = scopeOf(permissions)
        const key = this.#key('token', repo, scope)
        const cached = await this.#ctx.kv.get<string>(key)

        if (cached) {
            return cached
        }

        // One JWT for both calls: one signed just now is not one from the cache, though it could be read there.
        let signing: Promise<Kept<string>> | undefined
        const appJwt = () => {
            signing ??= this.#appJwt()
            return signing
        }
        const installation = await this.#installation(repo, appJwt)
        const operation = TOKEN
        const jwt = await appJwt()
        const response = await this.request(`/app/installations/${installation.value}/access_tokens`, {
            method: 'POST',
            operation: operation.text,
            token: jwt.value,
            body: { repositories: [splitRepo(repo)?.name], permissions }
        })

        if (response.status === 404 || response.status === 422) {
            // Uninstalled, or the repository was removed from the installation since it was cached.
            await this.#ctx.kv.delete(this.#key('installation', repo))
        }

        if (response.status === 403 || response.status === 422) {
            throw await githubError(response, operation, {
                now: this.#ctx.clock.now(),
                ...said('github.may_not_use', {
                    params: { scope, repo },
                    message: `The GitHub App may not use ${scope} on ${repo}.`,
                    hint: 'Grant the App these permissions and add the repository to its installation.'
                })
            })
        }

        if (!response.ok) {
            const kept = { jwt: jwt.cached, installation: installation.cached }
            throw await this.#appError(response, operation, repo, kept)
        }

        return this.#keep(key, response, operation)
    }

    /** The token of an answer that issued one, kept while it lasts. */
    async #keep(key: string, response: Response, operation: Operation): Promise<string> {
        const { token, expires_at } = await jsonOf<{ token: string; expires_at?: unknown }>(
            response,
            operation,
            (issued) => typeof issued.token === 'string' && issued.token !== ''
        )
        const expiry = typeof expires_at === 'string' ? Date.parse(expires_at) : Number.NaN
        const secondsLeft = Math.floor((expiry - this.#ctx.clock.now().getTime()) / 1000) - 300

        // Without a usable expiry the token still works: it is asked for anew next time.
        if (Number.isFinite(secondsLeft)) {
            await this.#ctx.kv.set(key, token, Math.max(0, Math.min(TOKEN_TTL_SECONDS, secondsLeft)))
        }

        return token
    }

    /** What the App may ask with its own JWT, such as where it is installed. */
    async asApp(path: string, operation: Operation | string): Promise<Response> {
        const jwt = await this.#appJwt()
        const response = await this.request(path, { operation: textOf(operation), token: jwt.value })

        if (response.ok) return response

        throw await this.#jwtError(response, operation, jwt.cached)
    }

    /** A token for every repository of one installation, to read which they are. */
    async accountToken(installationId: number, permissions: Permissions): Promise<string> {
        const key = this.#accountKey(installationId, permissions)
        const cached = await this.#ctx.kv.get<string>(key)

        if (cached) return cached

        const operation = TOKEN
        const jwt = await this.#appJwt()
        const response = await this.request(`/app/installations/${installationId}/access_tokens`, {
            method: 'POST',
            operation: operation.text,
            token: jwt.value,
            body: { permissions }
        })

        if (!response.ok) throw await this.#jwtError(response, operation, jwt.cached)

        return this.#keep(key, response, operation)
    }

    /** After a 401 on an account's token: it was revoked, so the next call asks for a new one. */
    async forgetAccountToken(installationId: number, permissions: Permissions): Promise<void> {
        await this.#ctx.kv.delete(this.#accountKey(installationId, permissions))
    }

    #accountKey(installationId: number, permissions: Permissions) {
        return this.#key('account-token', installationId, scopeOf(permissions))
    }

    /** A refusal of a call made with the App's JWT that is not about one repository. */
    async #jwtError(
        response: Response,
        operation: Operation | string,
        cached: boolean
    ): Promise<ConnectorError> {
        const now = this.#ctx.clock.now()

        if (response.status !== 401) return githubError(response, operation, { now })

        await this.#ctx.kv.delete(this.#key('jwt'))
        const refused = await githubError(response, operation, { now, ...refusedCredentials() })

        return cached ? stale(refused) : refused
    }

    /** Whether this GitHub accepts `return_run_details`; an older server refuses the key (422). */
    async acceptsRunDetails(): Promise<boolean> {
        return (await this.#ctx.kv.get<boolean>(this.#key('no-run-details'))) !== true
    }

    async rememberNoRunDetails(): Promise<void> {
        try {
            await this.#ctx.kv.set(this.#key('no-run-details'), true, 24 * 3600)
        } catch {
            try {
                void Promise.resolve(
                    this.#ctx.log.warn(
                        'Could not cache GitHub workflow dispatch compatibility; check the connector cache.'
                    )
                ).catch(() => undefined)
            } catch {
                // A faulty logger must not override the provider's dispatch outcome either.
            }
        }
    }

    /** After a 401 on an installation token: it was revoked, so the next call asks for a new one. */
    async forgetToken(repo: string, permissions: Permissions): Promise<void> {
        await this.#ctx.kv.delete(this.#key('token', repo, scopeOf(permissions)))
    }
}
