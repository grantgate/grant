// SPDX-License-Identifier: Apache-2.0
// Node composition root (09 §3). Serves the API and the built dashboard from one process.

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname } from 'node:path'
import { createApiTokens, createAuth, createSetupTokens } from '@grantgate/auth'
import { describeAllowlist } from '@grantgate/connector-sdk'
import { startSetup, uuidv7Generator } from '@grantgate/core'
import { openPg, openSqlite, type Store } from '@grantgate/db'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { pino } from 'pino'
import { createApp, probeApp } from './app.ts'
import { betterAuthLog } from './auth-log.ts'
import { nodeClientIp } from './client-ip.ts'
import { type Config, loadConfig } from './config.ts'
import { CONNECTION_HEALTH_JOB, healthCheckHandler, healthChecks } from './connection-health.ts'
import { createConnectionTester } from './connection-test.ts'
import {
    type ConnectorRuntimeOptions,
    connectorLogger,
    memoryKv,
    testConnection
} from './connector-runtime.ts'
import { MODULES } from './connectors.ts'
import { createEgress } from './egress.ts'
import { createJobRunner, jobRetention } from './jobs.ts'
import { deriveSubkey } from './keys.ts'
import { loginFrom, passkeyProblem } from './login.ts'
import { createScheduler } from './scheduler.ts'
import { createSecretVault, missingKeks } from './secret-vault.ts'
import { announceSetup } from './setup-link.ts'

let config: Config

try {
    config = loadConfig(process.env)
} catch (error) {
    // A readable list of what to fix, not a stack trace (09 §16).
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
}

const log = pino({ level: config.GRANT_LOG_LEVEL })
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string
}

const privateAccess = describeAllowlist(config.GRANT_EGRESS_ALLOW_PRIVATE)

if (privateAccess.length > 0) {
    // Operators should see what Grant may reach inside their network (13 §7.3).
    log.warn({ allowPrivate: privateAccess }, 'egress to these private destinations is allowed')
}

/** `file:/data/grant.db` is SQLite; `postgres://…` is Postgres (09 §16.1). */
async function openStore(url: string): Promise<Store> {
    if (url.startsWith('file:')) {
        const path = url.slice('file:'.length)

        mkdirSync(dirname(path), { recursive: true })
        return openSqlite(path)
    }

    if (/^postgres(ql)?:\/\//.test(url)) {
        return openPg(url, { onError: (error) => log.error({ err: error }, 'postgres pool error') })
    }

    throw new Error('GRANT_DATABASE_URL must start with file: (SQLite) or postgres:// (Postgres).')
}

let store: Store

try {
    store = await openStore(config.GRANT_DATABASE_URL)
} catch (error) {
    log.fatal({ err: error }, 'cannot open the database')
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
    log.fatal({ err: error }, 'cannot read which master keys sealed the stored secrets')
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
// One for the Test button and the health job, so the two never test the same connection version at once.
const tester = createConnectionTester({
    store,
    test: (connection, signal) => testConnection(runtime, MODULES.get(connection.kind), connection, signal)
})
const login = loginFrom(config)
const auth = createAuth({
    database: store.authDatabase,
    baseURL: config.GRANT_BASE_URL,
    secret: deriveSubkey(config.GRANT_MASTER_KEY, 'auth'),
    ...login.auth,
    // Instance admins create organizations; everyone else is invited (12 §3.2).
    canCreateOrganization: (user) => user.isInstanceAdmin,
    clock,
    ids,
    log: betterAuthLog(log)
})
const setup = { setup: store, tokens: createSetupTokens(), clock, ids }

const passkeyIssue = login.passkey ? passkeyProblem(config.GRANT_BASE_URL) : undefined

if (passkeyIssue) {
    // Setup asks for a passkey, so it cannot finish until this is fixed.
    log.warn(passkeyIssue)
}

if (login.providers.length === 0) {
    log.warn(
        'no login provider is set: set GRANT_AUTH_GITHUB_*, GRANT_AUTH_GOOGLE_* or GRANT_AUTH_OIDC_* so people can sign in'
    )
}

try {
    announceSetup(
        await startSetup(setup, config.GRANT_SETUP_TOKEN),
        { baseUrl: config.GRANT_BASE_URL, preset: config.GRANT_SETUP_TOKEN !== undefined },
        { warn: (fields, message) => log.warn(fields, message), write: (text) => process.stdout.write(text) }
    )
} catch (error) {
    log.fatal({ err: error }, 'cannot prepare first-run setup')
    process.exit(1)
}

// A worker answers only its probes over HTTP (09 §4.2).
const app =
    config.GRANT_ROLE === 'worker'
        ? probeApp()
        : createApp({
              version,
              baseUrl: config.GRANT_BASE_URL,
              identity: {
                  auth,
                  setup,
                  providers: login.providers,
                  passkey: login.passkey,
                  clientIp: nodeClientIp(config.GRANT_TRUST_PROXY),
                  onSetupCompleted: (event) =>
                      log.info({ event: 'setup.completed', ...event }, 'setup completed'),
                  projects: {
                      store,
                      clock,
                      ids,
                      onProjectEvent: (event) => log.info({ event: event.type, ...event }, event.type),
                      onConfigEvent: (event) => log.info({ event: event.type, ...event }, event.type),
                      releases: store
                  },
                  connections: {
                      store,
                      vault,
                      clock,
                      ids,
                      tester,
                      onEvent: (event) => log.info({ event: event.type, ...event }, event.type)
                  },
                  tokens: {
                      ports: {
                          apiTokens: store,
                          tokens: createApiTokens(),
                          clock,
                          ids,
                          onTouchFailed: (error) =>
                              log.warn({ err: error }, 'could not record when an API token was used')
                      },
                      projects: store,
                      onEvent: (event) => log.info({ event: event.type, ...event }, event.type),
                      releases: { releases: store, clock, ids }
                  },
                  onActivationFailed: (error) =>
                      log.warn(
                          { err: error },
                          'setup completed, but the new organization could not be made active'
                      )
              }
          })

// The dashboard is a static SPA: serve its files, and fall back to index.html for client routes.
const webRoot = process.env.GRANT_WEB_ROOT ?? new URL('../../web/dist', import.meta.url).pathname

if (config.GRANT_ROLE === 'worker') {
    log.info({ role: config.GRANT_ROLE }, 'serving the probes only')
} else if (existsSync(webRoot)) {
    app.use('/*', serveStatic({ root: webRoot }))
    app.get('*', serveStatic({ root: webRoot, path: 'index.html' }))
} else {
    log.warn({ webRoot }, 'dashboard build not found, serving the API only')
}

const server = serve({ fetch: app.fetch, port: config.GRANT_PORT }, ({ port }) => {
    log.info({ port, version, role: config.GRANT_ROLE }, 'grant listening')
})

/** Jobs running when the process is told to stop get this long to finish; the rest are claimed again. */
const SHUTDOWN_GRACE_MS = 20_000
const SCHEDULER_TICK_MS = 15_000

// Background work (09 §8): `web` replicas leave it to the workers (D-09.1).
const background = config.GRANT_ROLE === 'web' ? undefined : startBackground()

function startBackground() {
    const jobLog = log.child({ component: 'jobs' })
    const runner = createJobRunner({
        store,
        handlers: { [CONNECTION_HEALTH_JOB]: healthCheckHandler({ store, tester }) },
        worker: `${hostname()}/${process.pid}/${ids.next()}`,
        concurrency: config.GRANT_WORKER_CONCURRENCY,
        pollMs: config.GRANT_JOB_POLL_MS,
        clock,
        log: jobLog
    })
    const scheduler = createScheduler({
        tasks: [
            healthChecks({
                store,
                ids,
                kinds: [...MODULES].filter(([, module]) => module.test).map(([kind]) => kind)
            }),
            jobRetention(store)
        ],
        clock,
        log: jobLog
    })

    runner.start()
    scheduler.start(SCHEDULER_TICK_MS)
    return { runner, scheduler }
}

let stopping = false

async function shutdown(signal: string) {
    if (stopping) {
        return
    }

    stopping = true
    log.info({ signal }, 'stopping')
    server.close()

    try {
        await background?.scheduler.stop()
        await background?.runner.stop(SHUTDOWN_GRACE_MS)
        await store.close()
    } catch (error) {
        log.error({ err: error }, 'could not stop cleanly')
        process.exit(1)
    }

    process.exit(0)
}

process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))
