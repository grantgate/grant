// SPDX-License-Identifier: Apache-2.0
// Node composition root (09 §3). Serves the API and the built dashboard from one process.

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname } from 'node:path'
import { createApiTokens, createAuth, createSetupTokens } from '@grantgate/auth'
import { describeAllowlist } from '@grantgate/connector-sdk'
import { createChangeFeed, startSetup, uuidv7Generator } from '@grantgate/core'
import {
    type GuardedCallbackResultStore,
    openPg,
    openSqlite,
    pgChanges,
    type RunDecisionStore,
    type RunWorkStore,
    type Store,
    telling
} from '@grantgate/db'
import { serve } from '@hono/node-server'
import { pino } from 'pino'
import { createApp, probeApp } from './app.ts'
import { startMaintenance } from './approval-expiry.ts'
import { type AuditEvent, createAuditRecorder, memberReports } from './audit-record.ts'
import { betterAuthLog } from './auth-log.ts'
import { channelPace } from './card-delivery.ts'
import { nodeClientIp } from './client-ip.ts'
import { type Config, ConfigError, loadConfig } from './config.ts'
import { healthChecks } from './connection-health.ts'
import { lookupWith } from './connection-lookups.ts'
import { createConnectionTester } from './connection-test.ts'
import {
    type ConnectorRuntimeOptions,
    connectorContext,
    connectorLogger,
    memoryKv,
    testConnection
} from './connector-runtime.ts'
import { logExecutorChecksTo, MODULES } from './connectors.ts'
import { serveDashboard } from './dashboard.ts'
import { refusedDatabase } from './database-access.ts'
import { createEgress } from './egress.ts'
import { errorFields, grantText, logFields, safeErrors } from './error-text.ts'
import { createInvitationTokens } from './invitation-token.ts'
import { jobHandlers } from './job-handlers.ts'
import { createJobRunner, jobRetention } from './jobs.ts'
import { deriveSubkey } from './keys.ts'
import { createLinkTokens } from './link-token.ts'
import { createLiveHub, type LiveHub } from './live-hub.ts'
import { loginFrom, passkeyProblem } from './login.ts'
import { tellingMembers } from './member-changes.ts'
import type { ReleaseCardOptions } from './release-cards.ts'
import { runCardScan } from './run-card-scan.ts'
import { composeRuns } from './run-composition.ts'
import { createSecretVault, missingKeks } from './secret-vault.ts'
import { announceSetup } from './setup-link.ts'

let config: Config

try {
    config = loadConfig(process.env)
} catch (error) {
    // A readable list of what to fix, not a stack trace (09 §16).
    console.error(
        grantText(error) ??
            JSON.stringify({
                ...errorFields(error),
                msg: 'Grant cannot start: could not load the configuration'
            })
    )
    process.exit(1)
}

const log = pino({ level: config.GRANT_LOG_LEVEL, ...safeErrors })
logExecutorChecksTo(log)
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string
}

const privateAccess = describeAllowlist(config.GRANT_EGRESS_ALLOW_PRIVATE)

if (privateAccess.length > 0) {
    // Operators should see what Grant may reach inside their network (13 §7.3).
    log.warn({ allowPrivate: privateAccess }, 'egress to these private destinations is allowed')
}

type ServerStore = Store & GuardedCallbackResultStore & RunDecisionStore & RunWorkStore

/** `file:/data/grant.db` is SQLite; `postgres://…` is Postgres (09 §16.1). */
async function openStore(url: string): Promise<ServerStore> {
    if (url.startsWith('file:')) {
        const path = url.slice('file:'.length)

        mkdirSync(dirname(path), { recursive: true })
        return openSqlite(path)
    }

    if (/^postgres(ql)?:\/\//.test(url)) {
        // This can wait long for another server to migrate, with nothing yet under way. A signal ends the
        // process at once, which node as PID 1 without an init does only where something listens.
        const stop = (signal: string) => {
            log.info({ signal }, 'stopping')
            process.exit(0)
        }
        process.once('SIGTERM', stop).once('SIGINT', stop)

        try {
            return await openPg(url, {
                onError: (error) => log.error(logFields(error), 'postgres pool error'),
                onMigrationWait: (message) => log.warn(message)
            })
        } finally {
            process.off('SIGTERM', stop).off('SIGINT', stop)
        }
    }

    throw new ConfigError('GRANT_DATABASE_URL must start with file: (SQLite) or postgres:// (Postgres).')
}

// What pages follow is told here once it is committed, by requests and jobs alike (09 §10). On PostgreSQL it
// is carried between the processes, so that a web replica hears what a worker did.
const between = /^postgres(ql)?:\/\//.test(config.GRANT_DATABASE_URL)
    ? pgChanges({
          url: config.GRANT_DATABASE_URL,
          failed: (error, hint) =>
              log.warn(logFields(error), hint ?? 'changes were not carried between processes')
      })
    : undefined
const changes =
    between ?? createChangeFeed((error) => log.error(logFields(error), 'a listener for changes failed'))

let store: ServerStore

try {
    store = telling(await openStore(config.GRANT_DATABASE_URL), changes)
} catch (error) {
    log.fatal(
        logFields(error),
        refusedDatabase(config.GRANT_DATABASE_URL, error) ??
            'cannot open the database or apply its migrations: check GRANT_DATABASE_URL, with its password and TLS settings, and that the database is running'
    )
    process.exit(1)
}

const vault = createSecretVault(config.GRANT_MASTER_KEY)

try {
    // Fail closed (13 §8.4): a secret wrapped by a key no longer configured cannot be opened, so the server
    // does not start and pretend it could use it.
    const missing = await missingKeks(store, vault)

    if (missing.length > 0) {
        log.fatal(
            { code: 'KEK_MISSING', kekIds: missing },
            'stored secrets were sealed with a master key that GRANT_MASTER_KEY no longer holds: add that key back (after the new one, comma separated) and start again'
        )
        process.exit(1)
    }
} catch (error) {
    log.fatal(logFields(error), 'cannot read which master keys sealed the stored secrets')
    process.exit(1)
}

const clock = { now: () => new Date() }
const connectorLog = connectorLogger(log)
const runtime: ConnectorRuntimeOptions = {
    store,
    vault,
    http: createEgress({ privateAccess: config.GRANT_EGRESS_ALLOW_PRIVATE, version, log: connectorLog }),
    baseUrl: config.GRANT_BASE_URL,
    clock,
    log: connectorLog,
    kv: memoryKv(clock)
}
const ids = uuidv7Generator(clock)
const audit = createAuditRecorder({ audit: store, clock, ids, log })
const linkTokens = createLinkTokens({ masterKeys: config.GRANT_MASTER_KEY, clock, ids })
// Sends queued runs, follows them and takes their callbacks, each in the processes of its role (D-09.1).
// Cards and hooks are told of it with `runActions`: only then do they offer to run anything.
const runs = composeRuns({
    role: config.GRANT_ROLE,
    store,
    runtime,
    clock,
    ids,
    log: log.child({ component: 'runs' })
})
// One for the Test button and the health job, so in a process that runs both they never test the same
// connection version at once (replicas apart each test on their own).
const tester = createConnectionTester({
    store,
    test: (connection, signal) =>
        testConnection(runtime, MODULES.get(connection.kind), connection, signal, store)
})
/** The open pages this process tells what changed; none where it serves no people. */
let live: LiveHub | undefined

/** Sign-in, first-run setup and the API: what a process that serves people needs, and a worker does not. */
async function webApp() {
    const login = loginFrom(config)
    const passkeyIssue = login.passkey ? passkeyProblem(config.GRANT_BASE_URL) : undefined
    const auth = createAuth({
        database: store.authDatabase,
        baseURL: config.GRANT_BASE_URL,
        secret: deriveSubkey(config.GRANT_MASTER_KEY, 'auth'),
        ...tellingMembers(
            memberReports((event) => also(event)),
            changes
        ),
        ...login.auth,
        passkeyProblem: passkeyIssue,
        // Instance admins create organizations; everyone else is invited (12 §3.2).
        canCreateOrganization: (user) => user.isInstanceAdmin,
        clock,
        ids,
        log: betterAuthLog(log)
    })
    const setup = { setup: store, tokens: createSetupTokens(), clock, ids }
    live = createLiveHub({
        feed: changes,
        store,
        auth,
        clock,
        log: log.child({ component: 'live' }),
        maxStreams: config.GRANT_SSE_MAX_CONNECTIONS
    })

    if (passkeyIssue) {
        // Setup asks for a passkey, so it cannot finish until this is fixed.
        log.warn(passkeyIssue)
    }

    if (passkeyIssue || !login.passkey) {
        // Step-up is a passkey confirmation (12 §6), and nothing stands in for it.
        log.warn(
            'without passkeys, Grant refuses to make anyone an owner or admin, to publish a change to a protected environment, to run or decide on a run in one or one with a step-up guard, and to set the secret of the older release route'
        )
    }

    if (login.providers.length === 0) {
        log.warn(
            'no login provider is set: set GRANT_AUTH_GITHUB_*, GRANT_AUTH_GOOGLE_* or GRANT_AUTH_OIDC_* so people can sign in'
        )
    }

    const legacyOrganization = config.GRANT_LEGACY_SHIM_ORG

    if (legacyOrganization && !(await store.findOrganizationBySlug(legacyOrganization))) {
        log.warn(
            { organization: legacyOrganization },
            'GRANT_LEGACY_SHIM_ORG names no organization: POST /internal/release answers 404 until one has that URL name'
        )
    }

    try {
        announceSetup(
            await startSetup(setup, config.GRANT_SETUP_TOKEN),
            { baseUrl: config.GRANT_BASE_URL, preset: config.GRANT_SETUP_TOKEN !== undefined },
            {
                warn: (fields, message) => log.warn(fields, message),
                write: (text) => process.stdout.write(text)
            }
        )
    } catch (error) {
        log.fatal(logFields(error), 'cannot prepare first-run setup')
        process.exit(1)
    }

    /** The log line stays; the same event is recorded for the audit log beside it. */
    const also = (event: AuditEvent) => {
        log.info({ event: event.type, ...event }, event.type)
        void audit.record(event)
    }

    return createApp({
        version,
        baseUrl: config.GRANT_BASE_URL,
        log,
        runs: runs.callbacks,
        identity: {
            auth,
            setup,
            providers: login.providers,
            passkey: login.passkey,
            clientIp: nodeClientIp(config.GRANT_TRUST_PROXY),
            onSetupCompleted: (event) => {
                log.info({ event: 'setup.completed', ...event }, 'setup completed')
                void audit.record({ type: 'setup.completed', ...event })
            },
            projects: {
                store,
                clock,
                ids,
                onProjectEvent: also,
                onConfigEvent: also,
                onAccessEvent: also,
                releases: store
            },
            invitations: {
                tokens: createInvitationTokens(config.GRANT_MASTER_KEY),
                clock,
                onEvent: also
            },
            connections: {
                store,
                vault,
                clock,
                ids,
                tester,
                lookup: lookupWith(runtime, MODULES),
                log: connectorLog,
                onEvent: also
            },
            runStart: { store, clock, ids, log, onEvent: also },
            dryRun: {
                store,
                roles: store,
                clock,
                baseUrl: config.GRANT_BASE_URL,
                privateAccess: config.GRANT_EGRESS_ALLOW_PRIVATE,
                log
            },
            runReads: { store, clock, ids, log },
            overview: { store, clock, ids, log },
            releaseActions: { store, clock, log },
            ruleTest: { store, roles: store, clock },
            routeTest: { store, roles: store, clock },
            setupChecklist: { store, roles: store, clock, log: connectorLog },
            links: { store, tokens: linkTokens },
            legacyRelease: {
                organization: config.GRANT_LEGACY_SHIM_ORG,
                store,
                vault,
                releases: { releases: store, clock, ids },
                log: log.child({ component: 'legacy-release' }),
                onEvent: also
            },
            hooks: {
                store,
                runtime,
                tokens: linkTokens,
                baseUrl: config.GRANT_BASE_URL,
                runActions: true,
                clock,
                log: log.child({ component: 'hooks' })
            },
            runDecisions: { store, clock, ids, log, onEvent: also },
            runWork: { store, clock, log, onEvent: also },
            live: { hub: live },
            audit: { store, clock },
            tokens: {
                ports: {
                    apiTokens: store,
                    tokens: createApiTokens(),
                    clock,
                    ids,
                    onTouchFailed: (error) =>
                        log.warn(logFields(error), 'could not record when an API token was used')
                },
                projects: store,
                onEvent: also,
                onReleaseEvent: also,
                releases: { releases: store, clock, ids }
            },
            onActivationFailed: (failure) =>
                log.warn(failure, 'setup completed, but the new organization could not be made active')
        }
    })
}

// A worker answers only its probes over HTTP (09 §4.2), and leaves sign-in and first-run setup (with its
// setup link, of which only the newest few work) to the replicas that serve people.
const app = config.GRANT_ROLE === 'worker' ? probeApp() : await webApp()

const webRoot = process.env.GRANT_WEB_ROOT ?? new URL('../../web/dist', import.meta.url).pathname

if (config.GRANT_ROLE === 'worker') {
    log.info({ role: config.GRANT_ROLE }, 'serving the probes only')
} else if (existsSync(webRoot)) {
    serveDashboard(app, webRoot)
} else {
    log.warn({ webRoot }, 'dashboard build not found, serving the API only')
}

const server = serve({ fetch: app.fetch, port: config.GRANT_PORT }, ({ port }) => {
    log.info({ port, version, role: config.GRANT_ROLE }, 'grant listening')
})

/** Stops accepting connections, and waits up to `graceMs` for the requests under way. */
function closeServer(graceMs: number): Promise<void> {
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            // Still open: keep-alive connections, a stream. Their requests are cut short.
            if ('closeAllConnections' in server) {
                server.closeAllConnections()
            }
            resolve()
        }, graceMs)

        timer.unref()
        server.close(() => {
            clearTimeout(timer)
            resolve()
        })
    })
}

/** Requests and jobs under way when the process is told to stop get this long; the rest are claimed again. */
const SHUTDOWN_GRACE_MS = 20_000

// Background work (09 §8): `web` replicas leave it to the workers (D-09.1).
const background = config.GRANT_ROLE === 'web' ? undefined : startBackground()

function startBackground() {
    const jobLog = log.child({ component: 'jobs' })
    // The connection's notifier, with its secrets and SafeFetch (11 §5), for one job only.
    const notifierFor: ReleaseCardOptions['notifierFor'] = (connection, signal) => {
        const module = MODULES.get(connection.kind)
        const notifier = module?.create(connectorContext(runtime, connection, signal)).notifier
        const manifest = module?.manifest.notifier

        return notifier && manifest ? { notifier, manifest } : undefined
    }
    // A channel that asks to slow down is left alone by the cards of releases and of runs alike.
    const pace = channelPace()
    const runner = createJobRunner({
        store,
        handlers: jobHandlers({
            runs: runs.handlers,
            cards: {
                store,
                notifierFor,
                pace,
                baseUrl: config.GRANT_BASE_URL,
                runActions: true,
                clock,
                ids,
                log: jobLog
            },
            health: { store, tester }
        }),
        worker: `${hostname()}/${process.pid}/${ids.next()}`,
        concurrency: config.GRANT_WORKER_CONCURRENCY,
        pollMs: config.GRANT_JOB_POLL_MS,
        clock,
        log: jobLog
    })
    runner.start()
    const schedules = startMaintenance(store, {
        tasks: [
            healthChecks({
                store,
                ids,
                kinds: [...MODULES].filter(([, module]) => module.test).map(([kind]) => kind)
            }),
            jobRetention(store),
            runCardScan({ store, ids }),
            ...runs.tasks
        ],
        clock,
        elapsedMs: () => performance.now(),
        log: jobLog
    })

    return { runner, ...schedules }
}

let stopping = false

/** Resolves with the promise, or after `ms` if it has not settled by then (a database gone quiet). */
const within = (promise: Promise<unknown> | undefined, ms: number) =>
    Promise.race([promise, new Promise((resolve) => setTimeout(resolve, ms).unref())])

async function shutdown(signal: string) {
    if (stopping) {
        // Asked again: stop now, as Ctrl+C did before there was anything to wait for.
        log.warn({ signal }, 'stopping now, without waiting')
        process.exit(1)
    }

    stopping = true
    log.info({ signal }, 'stopping')

    // Whatever hangs, the process ends: past the grace period and a moment to close the database.
    setTimeout(() => {
        log.error({ graceMs: SHUTDOWN_GRACE_MS }, 'could not stop within the grace period; stopping now')
        process.exit(1)
    }, SHUTDOWN_GRACE_MS + 10_000).unref()

    try {
        // Open pages are let go first: their requests would otherwise last the whole grace period.
        live?.close()
        // No new requests, ticks or jobs; those under way share one grace period, then the database closes.
        await Promise.all([
            closeServer(SHUTDOWN_GRACE_MS),
            within(background?.maintenance.stop(), SHUTDOWN_GRACE_MS),
            within(background?.approvals.stop(), SHUTDOWN_GRACE_MS),
            background?.runner.stop(SHUTDOWN_GRACE_MS)
        ])
        // An audit write that has begun finishes before the store closes.
        await within(audit.settled(), SHUTDOWN_GRACE_MS)
        // What the last jobs wrote is still to be told.
        await within(between?.close(), 5000)
        await within(store.close(), 5000)
    } catch (error) {
        log.error(logFields(error), 'could not stop cleanly')
        process.exit(1)
    }

    process.exit(0)
}

process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))
