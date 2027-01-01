// SPDX-License-Identifier: Apache-2.0
// What a connection offers to choose from, for the dashboard (.plan/09 §13.3, 11 D-11.11): who may read which
// list, what is kept of it for a while, and the limits on asking the provider. Every text in a list is the
// provider's; the connector has cleaned it.

import { connectionRefusal } from '@grantgate/config-model'
import {
    ConnectorError,
    type ConnectorModule,
    LOOKUP_TIMEOUT_MS,
    type Logger,
    type LookupResult
} from '@grantgate/connector-sdk'
import type { Clock } from '@grantgate/core'
import type { ConfigStore, ConnectionRow, ConnectionStore, ProjectRoleStore } from '@grantgate/db'
import { joined, said } from '@grantgate/words'
import type { Context, Hono, MiddlewareHandler } from 'hono'
import { describe } from './api-docs.ts'
import * as api from './connection-lookups.docs.ts'
import { type ConnectorRuntimeOptions, connectorContext } from './connector-runtime.ts'
import type { ConnectorRegistry } from './connectors.ts'
import { forbidden, inProject, type OrgAccess } from './org-access.ts'
import { problem } from './problem.ts'
import { rateLimit } from './rate-limit.ts'

/** Reads one list with a connection's connector, or undefined where it reads none. */
export type ReadLookup = (
    connection: ConnectionRow,
    resource: string,
    params: Readonly<Record<string, string>>,
    signal: AbortSignal
) => Promise<LookupResult> | undefined

/** `ReadLookup` with this server's connectors, each built for the connection as it is now. */
export const lookupWith =
    (runtime: ConnectorRuntimeOptions, modules: ReadonlyMap<string, ConnectorModule>): ReadLookup =>
    (connection, resource, params, signal) =>
        modules
            .get(connection.kind)
            ?.create(connectorContext(runtime, connection, signal))
            .lookup?.(resource, params)

export interface LookupRouteOptions {
    store: Pick<ConnectionStore, 'getConnection'> &
        Pick<ConfigStore, 'findProject'> &
        Pick<ProjectRoleStore, 'projectRolesOf'>
    clock: Clock
    registry: ConnectorRegistry
    lists?: ConnectionLists
    log?: Pick<Logger, 'warn'>
}

/** One memory of the lists and one limit on reading them, for every route that asks a connection. */
export type ConnectionLists = ReturnType<typeof connectionLists>

/** How long a list is answered from memory: what GitHub takes away is offered no longer than this. */
export const KEPT_MS = 60_000
/** How long what was read is still known to whoever only checks against it: \`known\`. */
const KNOWN_MS = 10 * 60_000
const MAX_KEPT = 200
/** Lists read from the provider a minute for one connection: its limits are what runs live on too. */
export const READS_PER_MINUTE = 10
/** Requests a minute for one person, answered from memory or not. */
export const REQUESTS_PER_MINUTE = 60
const MAX_ITEMS = 100
const MAX_QUERY = 100
const MAX_PARAM = 200
/** The longest a provider's "wait" is taken at its word. */
const MAX_WAIT_MS = 60 * 60_000

/**
 * Lists as last read, for one version of a connection: an edit, such as another key or another address, leaves
 * nothing of the version before. A failure is not kept, but for the provider saying to wait: for the whole
 * connection, or where it says whose limit is spent, for what belongs to that account.
 */
export function connectionLists(read: ReadLookup, { clock, log }: Pick<LookupRouteOptions, 'clock' | 'log'>) {
    const kept = new Map<string, { result: LookupResult; at: number }>()
    const reading = new Map<string, Promise<LookupResult>>()
    /** When each list was last asked of the provider, whatever came of it. */
    const tried = new Map<string, number>()
    const waiting = new Map<string, { error: ConnectorError; until: number }>()
    const reads = rateLimit({ max: READS_PER_MINUTE, windowMs: 60_000, clock })

    const keep = <T>(map: Map<string, T>, key: string, value: T) => {
        map.delete(key)

        while (map.size >= MAX_KEPT) {
            map.delete(map.keys().next().value as string)
        }

        map.set(key, value)
    }

    type Params = Readonly<Record<string, string>>
    const keyOf = ({ id, rowVersion }: ConnectionRow, resource: string, params: Params) =>
        JSON.stringify([`${id}@${rowVersion}`, resource, params])

    /**
     * The list, `limited` where the connection has been read too often, or `unsupported`. `leave` is how many
     * of the reads a minute are left to others.
     */
    const list = async (
        connection: ConnectionRow,
        resource: string,
        params: Params,
        leave = 0
    ): Promise<LookupResult | 'limited' | 'unsupported'> => {
        const version = `${connection.id}@${connection.rowVersion}`
        const key = keyOf(connection, resource, params)
        // What one account's limit holds back: that owner's repositories, or a list that is of no one.
        const owner = params.repo?.split('/', 1)[0]?.toLowerCase()
        const account = JSON.stringify([version, ...(owner ? ['owner', owner] : ['list', resource])])
        const now = clock.now().getTime()
        const known = kept.get(key)

        if (known && now - known.at < KEPT_MS) return known.result

        const [wait] = [waiting.get(version), waiting.get(account)]
            .flatMap((each) => each ?? [])
            .sort((a, b) => b.until - a.until)

        if (wait && wait.until > now) throw wait.error.amended({ retryAfterMs: wait.until - now })

        const pending = reading.get(key)

        if (pending) return pending
        if (reads.left(connection.id) <= leave || !reads.take(connection.id)) return 'limited'

        // Not the request's signal: others may be waiting for this read, whoever leaves.
        const started = read(connection, resource, params, AbortSignal.timeout(LOOKUP_TIMEOUT_MS))

        if (!started) return 'unsupported'

        keep(tried, key, now)
        const done = started
            .then((result) => {
                keep(kept, key, { result, at: clock.now().getTime() })
                return result
            })
            .catch((error: unknown) => {
                if (!(error instanceof ConnectorError)) throw error

                const { rateLimitScope, retryAfterMs, providerStatus, sentToProvider } = error.options

                // It is gone: what was read of it before stands for nothing.
                if (error.code === 'not_found') kept.delete(key)

                if (error.code === 'rate_limited') {
                    const limited = rateLimitScope === 'account' ? account : version
                    const until = clock.now().getTime() + Math.min(retryAfterMs ?? 60_000, MAX_WAIT_MS)

                    // Reads under way are answered out of turn: a wait is never cut short.
                    if (until > (waiting.get(limited)?.until ?? 0)) keep(waiting, limited, { error, until })
                }

                // Nothing was sent, so the read cost the provider nothing.
                if (sentToProvider === 'no') reads.giveBack(connection.id)

                // Such as a repository not typed as owner/name: nothing for who runs the server to look at.
                if (error.code !== 'invalid_request' || sentToProvider !== 'no') {
                    // Neither what was asked about nor what was answered: they name repositories.
                    log?.warn('A connection’s list could not be read', {
                        connectionId: connection.id,
                        resource,
                        code: error.code,
                        providerStatus
                    })
                }

                throw error
            })
            .finally(() => reading.delete(key))

        reading.set(key, done)
        return done
    }

    /** What was last read of a list, and how long ago, without asking the provider. */
    const known = (connection: ConnectionRow, resource: string, params: Params) => {
        const found = kept.get(keyOf(connection, resource, params))
        const age = found ? clock.now().getTime() - found.at : KNOWN_MS

        return found && age < KNOWN_MS ? { result: found.result, age } : undefined
    }

    /** When the list was last asked of the provider; 0 where it was not, as far as is remembered. */
    const lastTried = (connection: ConnectionRow, resource: string, params: Params) =>
        tried.get(keyOf(connection, resource, params)) ?? 0

    return Object.assign(list, { known, lastTried })
}

/** What of a list holds `query`, as much of it as is answered at once. */
function matching(
    { items, incomplete, unusable, unusableWords, itemsWhole }: LookupResult,
    query: string
): LookupResult {
    const wanted = query.toLowerCase()
    const found = wanted
        ? items.filter(
              (item) => item.value.toLowerCase().includes(wanted) || item.label.toLowerCase().includes(wanted)
          )
        : items

    return {
        items: found.slice(0, MAX_ITEMS),
        incomplete: incomplete || found.length > MAX_ITEMS,
        // Said only where what is answered still names every one.
        ...(itemsWhole && found.length === items.length && found.length <= MAX_ITEMS && { itemsWhole }),
        ...(unusable !== undefined && { unusable, ...(unusableWords && { unusableWords }) })
    }
}

/** The answer to a connector's refusal, in its own words: never the provider's. */
function refused(c: Context, error: ConnectorError) {
    const { hint, providerStatus, retryAfterMs, words: named } = error.options
    // The connector names its message and hint: what is its message is the answer's detail.
    const { words } = joined(
        [{ message: error.message, words: named }],
        hint === undefined ? [] : [{ hint, words: named }]
    )
    const answer = { detail: error.message, ...(hint && { hint }), ...(words && { words }) }

    if (error.code === 'rate_limited') {
        const seconds = Math.ceil((retryAfterMs ?? 60_000) / 1000)
        c.header('retry-after', String(seconds))

        return problem(c, { status: 429, code: 'lookup.rate_limited', title: 'Asked to wait', ...answer })
    }

    if (error.code === 'not_found') {
        return problem(c, { status: 422, code: 'lookup.not_found', title: 'Not found there', ...answer })
    }

    if (error.code === 'auth_failed') {
        return problem(c, {
            status: 422,
            code: 'lookup.auth_failed',
            title: 'Could not sign in',
            ...answer
        })
    }

    // Not 403: that is what the person themselves may not do. GitHub refuses a token that asks too much with 422.
    if (error.code === 'permission_denied' || providerStatus === 422) {
        return problem(c, { status: 422, code: 'lookup.forbidden', title: 'Not allowed there', ...answer })
    }

    if (error.code === 'invalid_request' && providerStatus === undefined) {
        return problem(c, { status: 422, code: 'lookup.invalid', title: 'Cannot be read', ...answer })
    }

    return problem(c, { status: 502, code: 'lookup.unavailable', title: 'Could not be read', ...answer })
}

export function lookupRoutes(
    app: Hono<{ Variables: { access: OrgAccess } }>,
    member: MiddlewareHandler,
    { store, clock, registry, lists }: LookupRouteOptions
) {
    const requests = rateLimit({ max: REQUESTS_PER_MINUTE, windowMs: 60_000, clock })

    /** A list without a subject, such as every repository: it says what the whole connection reaches. */
    const isWide = (resource: string) =>
        [...registry.values()].some((manifest) =>
            manifest.lookups?.some((each) => each.resource === resource && !each.params?.length)
        )

    /** Refuses whoever may not read this list: before the connection is looked up, or anything kept. */
    async function refusedTo(c: Context, access: OrgAccess, resource: string) {
        if (access.permissions.has('project.configure')) return undefined

        if (isWide(resource)) {
            const { detail, words } = said('auth.forbidden.lookup_wide', {
                title: 'Needs project.configure',
                detail: 'Only the organization’s owners and admins can list everything a connection reaches. Type the repository as owner/name: its workflows, branches and tags, and the inputs of its workflows, can be listed for a project you configure.'
            })

            return forbidden(c, 'project.configure', detail, words)
        }

        const ref = c.req.query('project')
        const project = ref ? await store.findProject(access.orgId, ref) : undefined
        const there = project && (await inProject(access, store, project.id, clock.now()))

        if (there?.permissions.has('project.configure')) return undefined

        const { detail, words } = said('auth.forbidden.lookup_project', {
            title: 'Needs project.configure',
            detail: 'Listing what a connection reaches needs a project you configure: name it with ?project=.'
        })

        return forbidden(c, 'project.configure', detail, words)
    }

    app.get('/:id/lookup/:resource', describe(api.lookup))
    app.get('/:id/lookup/:resource', member, async (c) => {
        const access = c.get('access') as OrgAccess
        const resource = c.req.param('resource') ?? ''

        // Names of private repositories, in the answer and in a refusal, are for no cache.
        c.header('cache-control', 'no-store')

        if (!requests.take(access.session.user.id)) {
            c.header('retry-after', '60')
            return problem(c, {
                status: 429,
                code: 'lookup.limited',
                ...said('lookup.limited.person', {
                    params: { max: requests.max },
                    title: 'Asked too often',
                    detail: `Lists are read at most ${requests.max} times a minute for one person.`,
                    hint: 'Try again in a minute, or type the value.'
                })
            })
        }

        const barred = await refusedTo(c, access, resource)

        if (barred) return barred

        const row = await store.getConnection({ orgId: access.orgId }, c.req.param('id') ?? '')

        if (!row) {
            return problem(c, {
                status: 404,
                code: 'not_found',
                ...said('not_found.connection', {
                    title: 'Connection not found',
                    detail: 'There is no such connection in this organization.'
                })
            })
        }

        // With a project named, whoever asks, its limit counts: before the provider is asked, and before a
        // kept list is answered. Whoever reads for a project only has had to name one.
        const ref = c.req.query('project')

        if (ref !== undefined) {
            const project = await store.findProject(access.orgId, ref)

            if (!project) {
                return problem(c, {
                    status: 404,
                    code: 'not_found',
                    ...said('not_found.project', {
                        title: 'Project not found',
                        detail: 'There is no such project in this organization.'
                    })
                })
            }

            if (connectionRefusal(row, project.id, 'not_judged')) {
                return problem(c, {
                    status: 403,
                    code: 'connection.not_allowed',
                    ...said('connection.not_allowed.lists', {
                        title: 'Not for this project',
                        detail: 'This project may not use this connection, so Grant reads none of its lists for it.',
                        hint: 'Ask an owner or admin of the organization to allow the project, or choose another connection.'
                    })
                })
            }
        }

        if (row.status === 'disabled') {
            return problem(c, {
                status: 409,
                code: 'connection.disabled',
                ...said('connection.disabled.lookup', {
                    title: 'Turned off',
                    detail: 'This connection is turned off, so Grant does not use it.',
                    hint: 'Turn it on first.'
                })
            })
        }

        const manifest = registry.get(row.kind)
        const declared = manifest?.lookups?.find((each) => each.resource === resource)
        const unsupported = () => {
            const offered = declared || !lists ? [] : (manifest?.lookups ?? []).map((each) => each.resource)

            const kind = manifest?.displayName ?? row.kind
            const title = 'No such list'
            const detail = `${kind} connections offer no such list.`

            return problem(c, {
                status: 404,
                code: 'lookup.unsupported',
                ...(offered.length
                    ? said('lookup.unsupported.offers', {
                          params: { kind, lists: offered },
                          title,
                          detail,
                          hint: `They offer ${offered.join(', ')}.`
                      })
                    : said('lookup.unsupported.none', {
                          params: { kind },
                          title,
                          detail,
                          hint: 'They offer no lists: type the value.'
                      }))
            })
        }

        if (!declared || !lists) return unsupported()

        const params: Record<string, string> = {}
        const query = c.req.query('q') ?? ''

        const needed = declared.params ?? []

        for (const name of [...needed, ...(declared.optional ?? [])]) {
            const value = c.req.query(name) ?? ''

            // What may be left out is left out of what the connector is asked, too.
            if (!value && !needed.includes(name)) continue

            if (!value || value.length > MAX_PARAM) {
                const params = { name, max: MAX_PARAM }

                return problem(c, {
                    status: 422,
                    code: 'validation.failed',
                    ...(needed.includes(name)
                        ? said('validation.failed.lookup_needed', {
                              params,
                              title: 'Invalid request',
                              detail: `Say which ${name} the list is of with ?${name}=, at most ${MAX_PARAM} characters.`
                          })
                        : said('validation.failed.lookup_param', {
                              params,
                              title: 'Invalid request',
                              detail: `?${name}= is at most ${MAX_PARAM} characters.`
                          }))
                })
            }

            params[name] = value
        }

        if (query.length > MAX_QUERY) {
            return problem(c, {
                status: 422,
                code: 'validation.failed',
                ...said('validation.failed.lookup_query', {
                    params: { max: MAX_QUERY },
                    title: 'Invalid request',
                    detail: `?q= is at most ${MAX_QUERY} characters.`
                })
            })
        }

        let found: Awaited<ReturnType<NonNullable<typeof lists>>>

        try {
            found = await lists(row, resource, params)
        } catch (error) {
            if (!(error instanceof ConnectorError)) throw error

            return refused(c, error)
        }

        if (found === 'unsupported') return unsupported()

        if (found === 'limited') {
            c.header('retry-after', '60')
            return problem(c, {
                status: 429,
                code: 'lookup.limited',
                ...said('lookup.limited.connection', {
                    params: { max: READS_PER_MINUTE },
                    title: 'Asked too often',
                    detail: `A connection’s lists are read from its provider at most ${READS_PER_MINUTE} times a minute: its limits are shared with the runs.`,
                    hint: 'Try again in a minute, or type the value.'
                })
            })
        }

        return c.json(matching(found, query) satisfies api.LookupList)
    })
}
