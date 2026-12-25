// SPDX-License-Identifier: Apache-2.0
// Testing a GitHub connection (.plan/11 §5.2, §17): its settings, that the App signs in with the stored key,
// where it is installed, that it may start workflows there, and that a stored webhook secret can be opened.
// Each check says how to fix it. A failure that says nothing about the connection (GitHub down, rate limited,
// a timeout) is a warning: the connection may be fine, and `error` is kept for what is wrong with it. Nothing
// is started, and no installation token is asked for.

import {
    type ConnectorContext,
    ConnectorError,
    checkFailure,
    type HealthCheck,
    saidOf
} from '@grantgate/connector-sdk'
import { GitHubClient, githubError } from './client.ts'

/** GitHub's answer when the JWT's times are off, not its key: the fix is the server's clock. */
const CLOCK = /\b(iat|exp)\b|issued at|expiration time/i

/** A refused request as a check: a passing problem warns, one with the connection fails. */
function refused(id: string, error: ConnectorError): HealthCheck {
    return { id, status: error.options.retryable ? 'warn' : 'fail', message: saidOf(error) }
}

/** What to do about an answer, by its status, where GitHub's own text does not say. */
function hintFor(status: number): string {
    if (status === 404) {
        return 'Check the API URL: leave it empty for github.com; for GitHub Enterprise Server it ends in /api/v3.'
    }

    if (status === 403) {
        return 'Check that the App is not suspended, and that its settings page shows this Client ID.'
    }

    return 'GitHub did not answer as it should: test again in a few minutes.'
}

async function answerError(ctx: ConnectorContext, response: Response, operation: string) {
    const error = await githubError(response, operation, {
        now: ctx.clock.now(),
        hint: hintFor(response.status)
    })

    if (response.status === 401) {
        const provider = error.options.providerMessage ?? ''

        return error.amended(
            {
                hint: CLOCK.test(provider)
                    ? 'Set the Grant server’s clock right (NTP): the token is signed with its time.'
                    : 'Check the Client ID, and paste a current private key from the App’s settings page.'
            },
            CLOCK.test(provider)
                ? 'GitHub refused the App token’s times.'
                : 'GitHub refused the App credentials.'
        )
    }

    return error
}

type Installation = {
    account?: { login?: unknown; slug?: unknown; name?: unknown } | null
    suspended_at?: unknown
    permissions?: unknown
    target_type?: unknown
}

/** Installations read a page at a time, at most this many pages: past that, the first are enough to judge. */
const PER_PAGE = 100
const MAX_PAGES = 10

/** Names in a sentence: the first ten, and how many more. */
const listed = (names: string[]) =>
    names.length > 10 ? `${names.slice(0, 10).join(', ')} and ${names.length - 10} more` : names.join(', ')

/** An account's name, whatever kind it is: users and organizations have a login, enterprises a slug. */
const accountName = (account: { login?: unknown; slug?: unknown; name?: unknown } | null | undefined) =>
    [account?.login, account?.slug, account?.name].find((each): each is string => typeof each === 'string') ??
    'an account'

/**
 * What runs ask GitHub for (11 §17.3): Actions is written to start and cancel a workflow and read to follow
 * one, and a repository's metadata is read for its default branch.
 */
const NEEDED = [
    { name: 'actions', level: 'write', said: 'Actions: Read and write' },
    { name: 'metadata', level: 'read', said: 'Metadata: Read-only' }
]
const LEVELS: Record<string, number> = { read: 1, write: 2, admin: 3 }

/** What of that `permissions` does not give, or undefined where GitHub did not say what they are. */
function missing(permissions: unknown): string[] | undefined {
    if (typeof permissions !== 'object' || permissions === null) return undefined

    const given = permissions as Record<string, unknown>
    const rank = (level: unknown) => LEVELS[String(level)] ?? 0

    return NEEDED.filter(({ name, level }) => !(rank(given[name]) >= rank(level))).map(({ said }) => said)
}

/**
 * Whether an installation can be judged on repository permissions. One on an enterprise account is given none,
 * whatever the App asks for ("Installing a GitHub App on your enterprise": only enterprise permissions are
 * granted), so it would be warned of for ever. One that does carry Actions is judged like any other.
 */
const holdsRepositories = ({ target_type, permissions }: Installation) =>
    target_type !== 'Enterprise' ||
    (typeof permissions === 'object' && permissions !== null && 'actions' in permissions)

/**
 * Whether the App may start workflows: what it asks for, then what each account has given it. An account
 * keeps what it had until an owner there approves what the App has asked for since.
 */
function permissionChecks(app: unknown, installations: Installation[]): HealthCheck[] {
    const unasked = missing(app)

    if (unasked && unasked.length > 0) {
        return [
            {
                id: 'permissions',
                status: 'fail',
                message: `The App does not ask for ${listed(unasked)}, so it cannot run workflows. Give it that in its settings, under Permissions & events > Repository permissions; an owner of each account it is installed on then has to approve the change.`
            }
        ]
    }

    const judged = installations.filter(holdsRepositories).map((each) => ({
        account: accountName(each.account),
        lacks: missing(each.permissions)
    }))
    const behind = judged.filter((each) => each.lacks && each.lacks.length > 0)
    const unsaid = judged.filter((each) => !each.lacks).map((each) => each.account)
    const checks: HealthCheck[] = []

    if (behind.length > 0) {
        const names = listed(behind.map((each) => each.account))
        const lacked = listed([...new Set(behind.flatMap((each) => each.lacks ?? []))])

        checks.push({
            id: 'accept_permissions',
            // Somewhere else it may still run them: then this is a part of the connection, not all of it.
            status: behind.length === judged.length ? 'fail' : 'warn',
            message: unasked
                ? `An owner has to approve the App’s new permissions on ${names}, in the request GitHub sent them: until then ${lacked} is not given there, and workflows cannot be run.`
                : `The App is not given ${lacked} on ${names}, so workflows cannot be run there. Check that the App asks for it, under Permissions & events in its settings, and that an owner there has approved it.`
        })
    }

    if (unsaid.length > 0) {
        checks.push({
            id: 'permissions',
            status: 'warn',
            message: `GitHub did not say what the App is given on ${listed(unsaid)}, so Grant could not check that workflows can be run there. Check that the connection’s API URL reaches GitHub directly.`
        })
    }

    if (judged.length === 0 && installations.length > 0) {
        checks.push({
            id: 'permissions',
            status: 'warn',
            message:
                'Grant could not check that workflows can be run: the App is installed only on an enterprise account, which gives it no repositories. Install it on the organization or account that has them.'
        })
    } else if (checks.length === 0 && judged.length > 0) {
        checks.push({
            id: 'permissions',
            status: 'ok',
            message: 'The App may run workflows where it is installed (Actions: Read and write).'
        })
    }

    return checks
}

export async function testGitHub(ctx: ConnectorContext): Promise<HealthCheck[]> {
    let client: GitHubClient

    try {
        client = new GitHubClient(ctx)
    } catch (error) {
        return [{ id: 'settings', status: 'fail', message: checkFailure(error, 'settings', ctx.log) }]
    }

    let jwt: string

    try {
        jwt = await client.appJwt({ fresh: true })
    } catch (error) {
        return [{ id: 'private_key', status: 'fail', message: checkFailure(error, 'private_key', ctx.log) }]
    }

    const checks: HealthCheck[] = []
    const signIn = 'Signing in as the GitHub App'
    let app: Response

    try {
        app = await client.request('/app', { operation: signIn, token: jwt })
    } catch (error) {
        return [
            error instanceof ConnectorError
                ? refused('sign_in', error)
                : { id: 'sign_in', status: 'fail', message: checkFailure(error, 'sign_in', ctx.log) }
        ]
    }

    if (!app.ok) {
        return [refused('sign_in', await answerError(ctx, app, signIn))]
    }

    // A proxy or a stub may answer 200 with anything: only a name is read from it.
    const about = ((await app.json().catch(() => null)) ?? {}) as {
        name?: unknown
        slug?: unknown
        permissions?: unknown
    }
    const name = [about.name, about.slug].find((each): each is string => typeof each === 'string')

    checks.push({
        id: 'sign_in',
        status: 'ok',
        message: name ? `Signs in as the GitHub App ${name}.` : 'Signs in as the GitHub App.'
    })

    const listing = 'Listing the GitHub App installations'
    // The accounts where the App works now: what each has given it is judged once they are read.
    let working: Installation[] = []

    try {
        // GitHub answers a page at a time: every page is read (up to a bound), so an App installed on more
        // accounts than one page holds is judged on all of them.
        const all: Installation[] = []
        let refusedWith: Response | undefined

        for (let page = 1; page <= MAX_PAGES; page++) {
            const installed = await client.request(`/app/installations?per_page=${PER_PAGE}&page=${page}`, {
                operation: listing,
                token: jwt
            })

            if (!installed.ok) {
                refusedWith = installed
                break
            }

            const body = await installed.json().catch(() => null)
            const items: unknown[] = Array.isArray(body) ? body : []

            // Only objects can be installations; the page's size says whether there is another.
            all.push(
                ...items.filter((each): each is Installation => typeof each === 'object' && each !== null)
            )

            if (items.length < PER_PAGE) {
                break
            }
        }

        if (refusedWith) {
            checks.push({
                id: 'installed',
                status: 'warn',
                message: saidOf(await answerError(ctx, refusedWith, listing))
            })
        } else {
            working = all.filter((each) => each.suspended_at == null)

            const active = working.map((each) => accountName(each.account))
            const suspended = all
                .filter((each) => each.suspended_at != null)
                .map((each) => accountName(each.account))

            if (active.length > 0) {
                checks.push({ id: 'installed', status: 'ok', message: `Installed on ${listed(active)}.` })
            } else if (suspended.length > 0) {
                checks.push({
                    id: 'installed',
                    status: 'warn',
                    message: `The App is suspended on ${listed(suspended)}: an owner there can unsuspend it under Settings > GitHub Apps.`
                })
            } else {
                checks.push({
                    id: 'installed',
                    status: 'warn',
                    message:
                        'The App is not installed anywhere yet: install it on the repositories whose workflows Grant runs.'
                })
            }

            if (active.length > 0 && suspended.length > 0) {
                checks.push({
                    id: 'suspended',
                    status: 'warn',
                    message: `The App is suspended on ${listed(suspended)}: workflows there cannot be run until it is unsuspended.`
                })
            }
        }
    } catch (error) {
        checks.push({ id: 'installed', status: 'warn', message: checkFailure(error, 'installed', ctx.log) })
    }

    checks.push(...permissionChecks(about.permissions, working))

    // Read apart: a secret that cannot be opened is one more check, not the end of those found so far.
    let webhookSecret: string | undefined

    try {
        webhookSecret = await ctx.secrets.getOptional('WEBHOOK_SECRET')
    } catch (error) {
        checks.push({
            id: 'webhook_secret',
            status: 'fail',
            message: checkFailure(error, 'webhook_secret', ctx.log)
        })
        return checks
    }

    // Nothing to warn of while no server route takes GitHub's webhooks: a missing secret changes nothing.
    if (webhookSecret === undefined) {
        checks.push({
            id: 'webhook_secret',
            status: 'ok',
            message:
                'No webhook secret is set, and none is needed yet: Grant receives no webhooks from GitHub and asks it for a run’s status.'
        })
    }

    return checks
}
