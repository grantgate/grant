// SPDX-License-Identifier: Apache-2.0
// A connection as its connector sees it (.plan/11 §5, 09 §5.1): the ConnectorContext the composition root
// builds for one connection, with its secrets opened from the vault as they are asked for, every request
// through SafeFetch, and a per-process cache. Testing a connection runs its connector's test with it.

import type { ChannelMode } from '@grantgate/config-model'
import {
    type Clock,
    type ConnectionInfo,
    type ConnectorContext,
    ConnectorError,
    type ConnectorManifest,
    type ConnectorModule,
    connectorCrypto,
    type HealthCheck,
    type Kv,
    type Logger,
    type SafeFetch
} from '@grantgate/connector-sdk'
import type { ConfigStore, ConnectionRow, ConnectionStore, ProjectSecretStore } from '@grantgate/db'
import { type Joined, joined, said, type Words } from '@grantgate/words'
import { keepsProjectSecrets } from './connection-form.ts'
import { errorFields, grantText, logFields, withCode } from './error-text.ts'
import { projectSecretSlot } from './project-secret-vault.ts'
import type { SecretVault } from './secret-vault.ts'

export interface ConnectorRuntimeOptions {
    store: Pick<ConnectionStore, 'readConnectionSecret'> & Pick<ProjectSecretStore, 'readProjectSecret'>
    vault: Pick<SecretVault, 'open'>
    http: SafeFetch
    /** GRANT_BASE_URL. */
    baseUrl: string
    clock: Clock
    log: Logger
    kv: Kv
}

/**
 * The whole test, sign-ins and all, at most this long (13 §7.1 caps one request at 30 s): less than a job's
 * time (JOB_TIMEOUT_MS), so a health check finds what the Test button would, not a job cut short.
 */
export const TEST_TIMEOUT_MS = 40_000

/** How often the cache drops the expired entries that nothing asked for. */
const SWEEP_MS = 60_000

/** A per-process cache: tokens and the like, which a restart may lose (11 §5). */
export function memoryKv(clock: Clock): Kv {
    const entries = new Map<string, { value: unknown; until: number }>()
    let nextSweepAt = 0

    return {
        async get<T>(key: string) {
            const entry = entries.get(key)

            if (!entry || entry.until <= clock.now().getTime()) {
                entries.delete(key)
                return undefined
            }

            return entry.value as T
        },
        async set(key, value, ttlSeconds) {
            const now = clock.now().getTime()

            // What nobody asks for again, such as a changed connection's, would otherwise stay for good.
            if (now >= nextSweepAt) {
                nextSweepAt = now + SWEEP_MS

                for (const [stale, entry] of entries) {
                    if (entry.until <= now) entries.delete(stale)
                }
            }

            // A lifetime that is not a positive number (an expiry a provider left out, read as NaN) is not
            // cached at all: kept, it would never expire.
            if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
                entries.delete(key)
                return
            }

            entries.set(key, { value, until: now + ttlSeconds * 1000 })
        },
        async delete(key) {
            entries.delete(key)
        }
    }
}

/** A kv seen through a prefix: one namespace per connection version. */
const scopedKv = (kv: Kv, prefix: string): Kv => ({
    get: (key) => kv.get(`${prefix}:${key}`),
    set: (key, value, ttlSeconds) => kv.set(`${prefix}:${key}`, value, ttlSeconds),
    delete: (key) => kv.delete(`${prefix}:${key}`)
})

/** A connection's kv not asked for this long is forgotten: nothing shared through it runs near as long. */
const IDLE_MS = 60 * 60_000

interface Scope {
    prefix: string
    kv: Kv
    askedAt: number
}

/** The kv of each connection's current version, for each kv it is a view of. */
const scopes = new WeakMap<Kv, { byConnection: Map<string, Scope>; sweptAt: number }>()

/**
 * The same object for every call of one version of a connection: a connector finds what it is doing by it,
 * such as a fetch of signing keys that requests arriving together share.
 */
function connectionKv(kv: Kv, connectionId: string, version: number, now: number): Kv {
    const known = scopes.get(kv) ?? { byConnection: new Map<string, Scope>(), sweptAt: now }
    scopes.set(kv, known)

    // A deleted connection is never asked for again, so age is what drops it too.
    if (now - known.sweptAt >= IDLE_MS) {
        known.sweptAt = now

        for (const [id, scope] of known.byConnection) {
            if (now - scope.askedAt >= IDLE_MS) known.byConnection.delete(id)
        }
    }

    // Each version of the connection caches apart: tokens signed with a key or for an address since
    // changed (every change of config or secrets is a new version) are never sent with the new ones.
    const prefix = `${connectionId}@${version}`
    let scope = known.byConnection.get(connectionId)

    if (scope?.prefix !== prefix) {
        scope = { prefix, kv: scopedKv(kv, prefix), askedAt: now }
        known.byConnection.set(connectionId, scope)
    }

    scope.askedAt = now
    return scope.kv
}

/** A connection and the version it was read at: its secrets are used only as they are at that version. */
type ReadConnection = ConnectionInfo & { rowVersion: number }

/**
 * A secret kept at another version than the address was read at was set, perhaps, for another address: it is
 * not used. Nor is one of a connection that is gone.
 */
function asRead(connection: ReadConnection, kept: { connectionRowVersion: number } | undefined) {
    if (kept?.connectionRowVersion === connection.rowVersion) return

    const { message, hint, words } = said('failure.connection_moved', {
        message: 'The connection changed while this was being prepared, so nothing was sent.',
        hint: 'Try again. A run that is still queued is sent again by itself.'
    })

    throw new ConnectorError('unavailable', message, { retryable: true, sentToProvider: 'no', hint, words })
}

/** What helps where a secret of a connection, or of a project, does not open. */
const unopened = (whose: 'connection' | 'project') =>
    whose === 'project'
        ? said('failure.secret_unopened.project', {
              hint: 'If it keeps happening, check the database and GRANT_MASTER_KEY. A single damaged value is fixed by setting it again on the project’s Secrets page.'
          })
        : said('failure.secret_unopened.connection', {
              hint: 'If it keeps happening, check the database and GRANT_MASTER_KEY. A single damaged value is fixed by setting it again on the connection’s page.'
          })

export function connectorContext(
    options: ConnectorRuntimeOptions,
    connection: ReadConnection,
    signal: AbortSignal,
    /** The project whose own values are read before the connection's: only for the work of its run. */
    projectId?: string
): ConnectorContext {
    const opening = async <T>(
        name: string,
        whose: 'connection' | 'project',
        step: () => T | Promise<T>
    ): Promise<T> => {
        try {
            return await step()
        } catch (error) {
            // Before any request: whatever failed (the database, the vault), nothing was sent to the provider,
            // so a caller deciding whether a message may already be there is not misled.
            const failed = `Grant could not open the ${whose}'s secret ${name}`
            const known = grantText(error)
            const { code } = errorFields(error)
            const id = `connection_check.secret_unopened.${whose}` as const
            const named =
                known !== undefined
                    ? joined(
                          [
                              said(`${id}_for`, { params: { name }, message: `${failed}:` }),
                              { message: known }
                          ],
                          []
                      ).words
                    : code === undefined
                      ? said(id, { params: { name }, message: `${failed}.` }).words
                      : said(`${id}_code`, {
                            params: { name, code },
                            message: withCode(`${failed}.`, error)
                        }).words
            const advice = unopened(whose)

            // Here, or nowhere: a check shows the ConnectorError below without logging it. The field is
            // `name` because the logger redacts a field whose name holds "secret".
            options.log.warn(`Could not open a ${whose}’s secret`, {
                connectionId: connection.id,
                name,
                ...logFields(error)
            })

            throw new ConnectorError(
                'unavailable',
                known === undefined ? withCode(`${failed}.`, error) : `${failed}: ${known}`,
                {
                    retryable: true,
                    sentToProvider: 'no',
                    hint: advice.hint,
                    words: joined(
                        [{ message: failed, words: named }],
                        [{ hint: advice.hint, words: advice.words }]
                    ).words
                },
                error
            )
        }
    }

    /** The project's value of the name, or nothing when it keeps none: one that cannot be opened is not that. */
    const readOwn = async (projectId: string, name: string) => {
        const { orgId, id: connectionId } = connection
        const kept = await opening(name, 'project', () =>
            options.store.readProjectSecret({ orgId }, { projectId, connectionId, name })
        )

        asRead(connection, kept)

        const sealed = kept?.secret

        return sealed
            ? opening(name, 'project', () => {
                  const { id: secretId, name, version } = sealed
                  const slot = projectSecretSlot({ orgId, projectId, connectionId, name, secretId, version })

                  return options.vault.open(slot, sealed)
              })
            : undefined
    }

    const readShared = async (name: string) => {
        const kept = await opening(name, 'connection', () =>
            options.store.readConnectionSecret({ orgId: connection.orgId }, connection.id, name)
        )

        asRead(connection, kept)

        const sealed = kept?.secret

        return sealed
            ? opening(name, 'connection', () =>
                  options.vault.open(
                      { orgId: connection.orgId, secretId: sealed.id, version: sealed.version },
                      sealed
                  )
              )
            : undefined
    }

    const read = async (name: string) =>
        (projectId === undefined ? undefined : await readOwn(projectId, name)) ?? (await readShared(name))

    /** A name a send needs and nothing keeps. */
    const missing = (name: string) => {
        const unsent = { retryable: false, sentToProvider: 'no' as const }

        if (projectId === undefined) {
            const { message, hint, words } = said('failure.secret_not_set', {
                params: { name },
                message: `The connection has no secret ${name}.`,
                hint: `Set ${name} on the connection’s page.`
            })

            return new ConnectorError('auth_failed', message, { ...unsent, hint, words })
        }

        const { message, hint, words } = said('failure.secret_missing', {
            params: { name },
            message: `Neither the project nor the connection has a secret ${name}.`,
            hint: `Set ${name} on the project’s Secrets page or the connection’s page.`
        })

        return new ConnectorError('auth_failed', message, { ...unsent, hint, words })
    }

    // GRANT_BASE_URL may end in a slash: joined as it is, the hook URL Google signs for would not match.
    const baseUrl = options.baseUrl.replace(/\/+$/, '')

    return {
        // What a connector is told of its connection, not the rest of a stored row (secret metadata, say).
        connection: {
            id: connection.id,
            orgId: connection.orgId,
            kind: connection.kind,
            name: connection.name,
            config: connection.config
        },
        http: options.http,
        secrets: {
            async get(name) {
                const value = await read(name)

                if (value === undefined) {
                    throw missing(name)
                }

                return value
            },
            getOptional: read
        },
        kv: connectionKv(options.kv, connection.id, connection.rowVersion, options.clock.now().getTime()),
        log: options.log,
        clock: options.clock,
        crypto: connectorCrypto,
        signal,
        baseUrl,
        hookUrl: hookUrlOf(baseUrl, connection.id)
    }
}

/**
 * The context a run is sent or followed up with: its project's own values are read before the connection's,
 * where the connector's connections can have them. Nothing else reads a project's value.
 */
export const runContext = (
    options: ConnectorRuntimeOptions,
    connection: ReadConnection,
    signal: AbortSignal,
    { projectId, manifest }: { projectId: string; manifest: ConnectorManifest }
) => connectorContext(options, connection, signal, keepsProjectSecrets(manifest) ? projectId : undefined)

/** Whether the service of this kind sends events to a connection's `/hooks/{id}`. */
export const takesHooks = (manifest: ConnectorManifest) =>
    manifest.notifier !== undefined && manifest.capabilities.includes('inbound')

/**
 * A connection's `/hooks/{id}`, the exact text a service signs its requests for: GRANT_BASE_URL may end in a
 * slash, and joined as it is the two would not match.
 */
export const hookUrlOf = (baseUrl: string, connectionId: string) =>
    `${baseUrl.replace(/\/+$/, '')}/hooks/${connectionId}`

/** `log` for as long as `allow` says, asked at each line. */
export function limitedLog(log: Logger, allow: () => boolean): Logger {
    const when = (level: keyof Logger) => (message: string, fields?: Record<string, unknown>) => {
        if (allow()) log[level](message, fields)
    }

    return { debug: when('debug'), info: when('info'), warn: when('warn'), error: when('error') }
}

export interface TestResult {
    status: 'ok' | 'degraded' | 'error'
    /** The first problem found, for the connection list: a failure before a warning. */
    detail: string | null
    /** What names the sentences of `detail`, where it is whole. */
    words?: Words | Joined
    checks: HealthCheck[]
    checkedAt: Date
}

/** The check of a test that threw: Grant's own words, or a fixed sentence, as members read it. */
function unfinished(error: unknown): HealthCheck {
    const prefix = said('connection_check.unfinished', { message: 'The test could not finish:' })
    const { code } = errorFields(error)
    const known = error instanceof ConnectorError ? error.message : grantText(error)
    const met = 'Grant met an unexpected error. Test again; if it keeps failing, see the server log.'
    const why =
        known !== undefined
            ? { message: known, words: error instanceof ConnectorError ? error.options.words : undefined }
            : code === undefined
              ? said('connection_check.met', { message: met })
              : said('connection_check.met_code', { params: { code }, message: withCode(met, error) })
    const advice = error instanceof ConnectorError ? error.options : undefined
    const { message, hint, words } = joined(
        [prefix, why],
        advice?.hint === undefined ? [] : [{ hint: advice.hint, words: advice.words }]
    )

    return {
        id: 'test',
        status: 'fail',
        message: `${message} ${hint}`.trim(),
        ...(words && {
            words: {
                ...words,
                ...(advice?.hint !== undefined && { hint: words.hint ?? [{ english: advice.hint }] })
            }
        })
    }
}

/** At most `max` characters, never half of a surrogate pair (which cannot be stored). */
const cut = (text: string, max: number) => Array.from(text).slice(0, max).join('')

/** Channels read for one test: the connector is told when there are more, and says what it checked. */
const CHANNELS_READ = 500

/** Runs the connector's test, or undefined when it has none. A test that throws is a failed check. */
export async function testConnection(
    options: ConnectorRuntimeOptions,
    module: ConnectorModule | undefined,
    /** With the projects that may use it: the channels of the others are not the test's to ask about. */
    connection: ReadConnection & Pick<ConnectionRow, 'projectIds'>,
    /** The caller's own limit, such as a job's: the test stops at whichever comes first. */
    signal?: AbortSignal,
    /** Where the channels of a chat connection are read from, for its test to check them. */
    store?: Pick<ConfigStore, 'connectionChannels'>
): Promise<TestResult | undefined> {
    if (!module?.test) {
        return undefined
    }
    // Read before the test: a database that cannot be read says nothing about the connection.
    const channels =
        module.manifest.notifier && store
            ? await store.connectionChannels(
                  { orgId: connection.orgId },
                  connection.id,
                  CHANNELS_READ + 1,
                  connection.projectIds
              )
            : []
    const uses = {
        channels: channels.slice(0, CHANNELS_READ).map(({ projectSlug, channelId, mode, target }) => ({
            mode: mode as ChannelMode,
            address: target,
            usedBy: `${projectSlug}/${channelId}`
        })),
        ...(channels.length > CHANNELS_READ && { more: true })
    }

    let checks: HealthCheck[]

    try {
        checks = await module.test(
            connectorContext(
                options,
                connection,
                signal
                    ? AbortSignal.any([AbortSignal.timeout(TEST_TIMEOUT_MS), signal])
                    : AbortSignal.timeout(TEST_TIMEOUT_MS)
            ),
            uses
        )
    } catch (error) {
        // Stopped by the caller (a job out of time, a shutdown): that says nothing about the connection, so
        // there is no result to record.
        if (signal?.aborted) {
            throw signal.reason
        }

        options.log.warn('A connection test could not finish', {
            connectionId: connection.id,
            ...logFields(error)
        })
        checks = [unfinished(error)]
    }

    // A connector may turn its cancelled requests into failed checks and return: still nothing found.
    if (signal?.aborted) {
        throw signal.reason
    }

    const failed = checks.find((check) => check.status === 'fail')
    const warned = checks.find((check) => check.status === 'warn')

    const worst = failed ?? warned
    const detail = worst ? cut(worst.message, 500) : null

    return {
        status: failed ? 'error' : warned ? 'degraded' : 'ok',
        detail,
        // A sentence that was cut is not the one its id names.
        ...(worst?.words && detail === worst.message && { words: worst.words }),
        checks,
        checkedAt: options.clock.now()
    }
}

/** Field names whose values are credentials, at any depth: never written to a log (13 §8, 11 §5). */
const SECRET_FIELD = /token|authorization|assertion|private_?key|secret|password|cookie|jwt|credential/i

/** A field set as it may be logged: every credential-named value replaced, however deep, within reason. */
export function redact(value: unknown, depth = 0): unknown {
    if (value === null || typeof value !== 'object') {
        return value
    }

    // Deeper than read is not written: what is under it could be a credential.
    if (depth > 6) {
        return '[truncated]'
    }

    if (Array.isArray(value)) {
        return value.map((each) => redact(each, depth + 1))
    }

    return Object.fromEntries(
        Object.entries(value).map(([key, each]) => [
            key,
            SECRET_FIELD.test(key) ? '[redacted]' : redact(each, depth + 1)
        ])
    )
}

/** The connectors' Logger on a pino-like log, fields redacted (and given first, as pino takes them). */
export function connectorLogger(log: {
    debug(fields: object, message: string): void
    info(fields: object, message: string): void
    warn(fields: object, message: string): void
    error(fields: object, message: string): void
}): Logger {
    const fieldsOf = (fields?: Record<string, unknown>) => redact(fields ?? {}) as object

    return {
        debug: (message, fields) => log.debug(fieldsOf(fields), message),
        info: (message, fields) => log.info(fieldsOf(fields), message),
        warn: (message, fields) => log.warn(fieldsOf(fields), message),
        error: (message, fields) => log.error(fieldsOf(fields), message)
    }
}
