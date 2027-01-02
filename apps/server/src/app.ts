// SPDX-License-Identifier: Apache-2.0
// HTTP routes. Composition of adapters into core ports happens in main.ts (09 §5.1).

import { type Auth, sessionCookieName } from '@grantgate/auth'
import { projectConfigJsonSchemaText, SCHEMA_VERSION } from '@grantgate/config-model'
import type {
    AnnouncePorts,
    ApiTokenPorts,
    CallbackPorts,
    Clock,
    IdGenerator,
    SetupPorts
} from '@grantgate/core'
import type { ConfigStore, ConnectionStore, RunReadStore } from '@grantgate/db'
import { said } from '@grantgate/words'
import { Hono } from 'hono'
import type { z } from 'zod'
import { snippetRoutes } from './action-snippet.ts'
import { describe } from './api-docs.ts'
import { referenceRoutes } from './api-reference.ts'
import * as api from './app.docs.ts'
import { appErrorHandler, consoleLog, type ErrorLog } from './app-error.ts'
import { type AuditRouteOptions, auditRoutes } from './audit-routes.ts'
import { type ChannelTestOptions, channelTestRoutes } from './channel-test.ts'
import { checkLimit } from './check-limit.ts'
import { type Caller, type ClientIp, callerOf } from './client-ip.ts'
import { connectionLists } from './connection-lookups.ts'
import { type ConnectionRouteOptions, connectionRoutes } from './connections.ts'
import { type ConnectorRegistry, EXECUTOR_CHECKS, EXECUTOR_SNIPPETS, orgConnections } from './connectors.ts'
import { type DryRunOptions, dryRunRoutes } from './dry-run.ts'
import type { errorFields } from './error-text.ts'
import { type HookOptions, hookRoutes } from './hooks.ts'
import { type InvitationRouteOptions, invitationRoutes, orgInvitationRoutes } from './invitations.ts'
import { keptSecretNames, ownSecretValues } from './kept-secret-names.ts'
import { type LegacyDeployResultOptions, legacyDeployResult } from './legacy-release-deploy.ts'
import { type LegacyReleaseReadyOptions, legacyReleaseReady } from './legacy-release-ready.ts'
import { type LegacyReleaseOptions, legacyReleaseRoutes } from './legacy-release-routes.ts'
import {
    type LegacyReleaseSettingsOptions,
    legacyReleaseSettingsRoutes
} from './legacy-release-settings-routes.ts'
import { confidential, type LinkRouteOptions, linkRoutes } from './link-routes.ts'
import type { LiveHub } from './live-hub.ts'
import { liveRoutes } from './live-routes.ts'
import type { LoginProvider } from './login.ts'
import { meRoutes } from './me.ts'
import { memberRoutes } from './members.ts'
import { openapiDocument } from './openapi.ts'
import { type OverviewOptions, overviewRoutes } from './overview.ts'
import { problem } from './problem.ts'
import { type ProjectAccessOptions, projectAccessRoutes } from './project-access.ts'
import { type ConfigRouteOptions, configRoutes } from './project-config.ts'
import { exportRoutes } from './project-export.ts'
import { importRoutes } from './project-import.ts'
import { projectSecretVault } from './project-secret-vault.ts'
import { type ProjectSecretOptions, projectSecretRoutes } from './project-secrets.ts'
import { type ProjectRouteOptions, projectRoutes } from './projects.ts'
import type { RateLimit } from './rate-limit.ts'
import { type ReleaseActionOptions, releaseActionRoutes } from './release-action-routes.ts'
import { releaseByHand } from './release-by-hand.ts'
import { type ReleaseReadOptions, releaseReadRoutes } from './release-reads.ts'
import { type ReleaseRouteOptions, releaseRoutes } from './releases.ts'
import { type RouteTestOptions, routeTestRoutes } from './route-test.ts'
import { type RuleTestOptions, ruleTestRoutes } from './rule-test.ts'
import { type RunDecisionRouteOptions, runDecisionRoutes } from './run-decision-routes.ts'
import { type RunReadOptions, runReadRoutes } from './run-read-routes.ts'
import { type RunStartOptions, runStartRoutes } from './run-start.ts'
import { type RunWorkRouteOptions, runWorkRoutes } from './run-work-routes.ts'
import { runCallbackRoutes } from './runs.ts'
import { setupRoutes } from './setup.ts'
import { type SetupChecklistOptions, setupChecklistRoutes } from './setup-checklist.ts'
import { tagTestRoutes } from './tag-test.ts'
import { templateRoutes } from './templates.ts'
import { type TokenRouteOptions, tokenRoutes } from './tokens.ts'

export interface AppOptions {
    version: string
    baseUrl: string
    /** Failures no route handled are logged here. */
    log?: ErrorLog
    /** Ids that tie such an answer to its log entry; UUIDv7 unless a test gives its own. */
    requestIds?: IdGenerator
    /** What the run callbacks are answered from; only tests leave it out. */
    runs?: CallbackPorts
    /** What the run callbacks’ limits count a minute by; the wall clock unless a test gives its own. */
    clock?: Clock
    /** Sign-in, sessions and first-run setup (12 D-12.24); absent in tests that need none of it. */
    identity?: {
        auth: Auth
        setup: SetupPorts & { ids: IdGenerator }
        providers: LoginProvider[]
        passkey: boolean
        clientIp?: ClientIp
        setupLimit?: RateLimit
        onSetupCompleted?: (event: { userId: string; organizationId: string } & Caller) => void
        onActivationFailed?: (failure: ReturnType<typeof errorFields>) => void
        /** Projects and their configuration (09 §13.3). */
        projects?: {
            /** Connections too: a document is checked against the organization's (03 §8). */
            store: ConfigRouteOptions['store'] &
                ConfigRouteOptions['roles'] &
                ProjectRouteOptions['projects'] &
                ProjectAccessOptions['store'] &
                ProjectSecretOptions['store'] &
                Pick<ConnectionStore, 'listConnectionKinds' | 'listConnections'> &
                Pick<RunReadStore, 'listUserIdentities'>
            clock: Clock
            ids: IdGenerator
            onProjectEvent?: ProjectRouteOptions['onEvent']
            onConfigEvent?: ConfigRouteOptions['onEvent']
            onAccessEvent?: ProjectAccessOptions['onEvent']
            /** Reading releases with the session (09 §13.4); absent in tests that need none of it. */
            releases?: ReleaseReadOptions['releases']
        }
        /** The organization's connections and their write-only secrets (11 §3, 13 §8). */
        connections?: {
            store: ConnectionRouteOptions['store']
            vault: ConnectionRouteOptions['vault']
            clock: Clock
            ids: IdGenerator
            registry?: ConnectorRegistry
            test?: ConnectionRouteOptions['test']
            tester?: ConnectionRouteOptions['tester']
            lookup?: ConnectionRouteOptions['lookup']
            log?: ConnectionRouteOptions['log']
            onEvent?: ConnectionRouteOptions['onEvent']
        }
        runStart?: Omit<RunStartOptions, 'auth' | 'clientIp'>
        /** Trying an action against a release, without running it. */
        dryRun?: Omit<DryRunOptions, 'auth' | 'checks'>
        /** What each rule of a draft says of the latest releases. */
        ruleTest?: Omit<RuleTestOptions, 'auth'>
        routeTest?: Omit<RouteTestOptions, 'auth'>
        channelTest?: Omit<ChannelTestOptions, 'auth' | 'baseUrl' | 'clientIp'>
        /** The front page of an organization. */
        overview?: Omit<OverviewOptions, 'auth'>
        /** What a project still needs before its buttons work. */
        setupChecklist?: Omit<SetupChecklistOptions, 'auth' | 'checks' | 'lists'>
        /** Reading runs (09 §13.4). */
        runReads?: Omit<RunReadOptions, 'auth'>
        /** What a person can run with a release. */
        releaseActions?: Omit<ReleaseActionOptions, 'auth' | 'checks'>
        /** `POST /internal/release`, for pipelines of the older release bot (.plan/15 §7). */
        legacyRelease?: Pick<LegacyReleaseOptions, 'organization' | 'log'> & {
            vault: LegacyReleaseOptions['vault'] & LegacyReleaseSettingsOptions['vault']
            store: LegacyReleaseOptions['store'] &
                LegacyReleaseReadyOptions['store'] &
                LegacyDeployResultOptions['store'] &
                LegacyReleaseSettingsOptions['store']
            releases: LegacyReleaseReadyOptions['releases']
            onEvent?: LegacyReleaseSettingsOptions['onEvent']
        }
        /** What chat platforms send (09 §7.3). */
        hooks?: Omit<HookOptions, 'auth'>
        /** The confirm page's reads of a chat link (08 §10.2). */
        links?: Omit<LinkRouteOptions, 'auth'>
        /** Inviting people to an organization, and accepting (12 §11.2). */
        invitations?: Omit<InvitationRouteOptions, 'auth' | 'baseUrl' | 'clientIp'>
        /** Deciding on runs that await approval (12 §14). */
        runDecisions?: Omit<RunDecisionRouteOptions, 'auth' | 'clientIp'>
        /** Ticking and finishing runs that are worked on in Grant (.plan/11 §19). */
        runWork?: Omit<RunWorkRouteOptions, 'auth' | 'signedIn' | 'callbacks' | 'clientIp'>
        /** Telling open pages what changed (09 §10). */
        live?: { hub: LiveHub }
        /** Reading the audit log (12 §19). */
        audit?: { store: AuditRouteOptions['store']; clock: Clock }
        /** API tokens and the projects they belong to (12 §7, D-12.27). */
        tokens?: {
            ports: ApiTokenPorts & { ids: IdGenerator }
            projects: Pick<ConfigStore, 'findProject' | 'getPublished'>
            onEvent?: TokenRouteOptions['onEvent']
            /** Announcing releases with a CI token (09 §7.1); absent in tests that need none of it. */
            releases?: AnnouncePorts
            announceLimit?: RateLimit
            /** What is announced through a token or by hand. */
            onReleaseEvent?: ReleaseRouteOptions['onEvent']
        }
    }
}

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

let configSchema: string | undefined

/** The probes alone: all a worker (GRANT_ROLE=worker) answers over HTTP (09 §4.2). */
export function probeApp(): Hono {
    const app = new Hono()

    app.get('/healthz', (c) => c.json({ ok: true }))

    // Phase 1 adds the database and migration checks here (09 §13.1).
    app.get('/readyz', (c) => c.json({ ok: true }))

    return app
}

export function createApp(options: AppOptions): Hono {
    const { version, baseUrl, log, requestIds, runs, identity } = options
    const app = probeApp()
    const origin = new URL(baseUrl).origin
    const sessionCookie = `${sessionCookieName(baseUrl)}=`
    /** The request carries Grant's session cookie; other cookies (a load balancer's, say) sign nobody in. */
    const signedIn = (cookie: string | undefined) =>
        (cookie ?? '').split(';').some((pair) => pair.trim().startsWith(sessionCookie))

    // Mounted sub-apps set no handler of their own, so theirs end up here too.
    app.onError(appErrorHandler(log, requestIds))

    // Runtime config for the SPA, so the image never bakes settings in at build time (D-09.9).
    app.get('/api/v1/meta', describe(api.meta))
    app.get('/api/v1/meta', async (c) =>
        c.json({
            version,
            baseUrl,
            edition: 'node',
            configSchemaVersion: SCHEMA_VERSION,
            ...(identity && {
                setupRequired: !(await identity.setup.setup.getSetupState()).completed,
                auth: {
                    providers: identity.providers.map(({ id, name }) => ({ id, name })),
                    passkey: identity.passkey
                }
            })
        } satisfies z.infer<typeof api.runtime>)
    )

    // For editors and other tools (03 §18): the same for everyone, so it needs no sign-in.
    app.get('/api/v1/schema/project-config.json', describe(api.configSchema))
    app.get('/api/v1/schema/project-config.json', (c) => {
        configSchema ??= projectConfigJsonSchemaText()

        return c.body(configSchema, 200, { 'content-type': 'application/schema+json' })
    })

    // Of the routes mounted here, so it names what this server answers and nothing else. Open to anyone (09).
    let openapi: string | undefined
    const openapiJson = () =>
        (openapi ??= JSON.stringify(openapiDocument(app.routes, version, sessionCookieName(baseUrl))))
    app.get('/api/v1/openapi.json', describe(api.openapi))
    app.get('/api/v1/openapi.json', (c) => c.body(openapiJson(), 200, { 'content-type': 'application/json' }))
    // The same document as a page to read.
    referenceRoutes(app, openapiJson)

    // The dashboard's confirm page (08 §10.2) holds a chat link in its address, the invitation page a
    // token in its fragment, and sign-in a path to return to. A page's `fetch` still says its origin under
    // `no-referrer`, for the check below.
    app.use('/l/*', confidential)
    app.use('/invitations/*', confidential)
    app.use('/login', confidential)

    // A request that a session cookie authenticates must come from Grant's own pages (09 §12, CSRF).
    // Better Auth checks its own routes; this covers Grant's.
    app.use('/api/v1/*', async (c, next) => {
        if (
            UNSAFE.has(c.req.method) &&
            signedIn(c.req.header('cookie')) &&
            c.req.header('origin') !== origin
        ) {
            return problem(c, {
                status: 403,
                code: 'auth.forbidden',
                ...said('auth.forbidden.cross_site', {
                    params: { origin },
                    title: 'Cross-site request refused',
                    detail: `Requests signed in with a session must come from ${origin}.`
                })
            })
        }

        await next()
    })

    if (identity) {
        // One memory and one limit for each connection, whichever route asks its provider what it offers.
        const { lookup, clock: listClock, log: listLog } = identity.connections ?? {}
        const lists =
            lookup &&
            listClock &&
            connectionLists(lookup, { clock: listClock, ...(listLog && { log: listLog }) })

        const clientIp = identity.clientIp ?? (() => null)
        // A person's checks of a configuration, counted across all the routes that run one.
        const checks = checkLimit(
            (identity.projects ?? identity.dryRun ?? identity.releaseActions ?? identity.setupChecklist)
                ?.clock ??
                options.clock ?? { now: () => new Date() }
        )

        app.on(['GET', 'POST'], '/api/auth/*', (c) => {
            const caller = callerOf(c, clientIp)

            return identity.auth.handler(c.req.raw, caller.ip, caller.userAgent)
        })
        app.route(
            '/api/v1/setup',
            setupRoutes({
                ports: identity.setup,
                auth: identity.auth,
                passkey: identity.passkey,
                clientIp,
                limit: identity.setupLimit,
                onCompleted: identity.onSetupCompleted,
                onActivationFailed: identity.onActivationFailed
            })
        )
        app.route('/api/v1/me', meRoutes(identity.auth))

        // Outside /api/v1: the secret in the body is the only thing that lets a request in.
        if (identity.legacyRelease) {
            const legacy = identity.legacyRelease

            app.route(
                '/internal',
                legacyReleaseRoutes({
                    ...legacy,
                    clock: legacy.releases.clock,
                    clientIp,
                    releaseReady: legacyReleaseReady(legacy),
                    ...(runs && { deployResult: legacyDeployResult({ ...legacy, callbacks: runs }) })
                })
            )
            app.route(
                '/api/v1/legacy-release',
                legacyReleaseSettingsRoutes({
                    ...legacy,
                    auth: identity.auth,
                    clock: legacy.releases.clock,
                    ids: legacy.releases.ids,
                    clientIp
                })
            )
        }

        // Outside /api/v1: no session is read here, and each request is checked by its connector.
        if (identity.hooks) {
            app.route('/hooks', hookRoutes({ ...identity.hooks, auth: identity.auth, clientIp }))
        }

        if (identity.projects) {
            const { store, clock, ids } = identity.projects
            const connections = orgConnections(store, identity.connections?.registry)

            app.route(
                '/api/v1/projects',
                projectRoutes({
                    auth: identity.auth,
                    projects: store,
                    roles: store,
                    clock,
                    ids,
                    clientIp,
                    onEvent: identity.projects.onProjectEvent
                })
            )
            app.route(
                '/api/v1/projects',
                importRoutes({
                    auth: identity.auth,
                    store,
                    clock,
                    ids,
                    grantVersion: version,
                    connections,
                    checks,
                    clientIp,
                    onEvent: identity.projects.onProjectEvent
                })
            )
            app.route('/api/v1/templates', templateRoutes(identity.auth))
            app.route(
                '/api/v1/projects',
                exportRoutes({
                    auth: identity.auth,
                    store,
                    roles: store,
                    clock,
                    grantVersion: version,
                    checks
                })
            )
            app.route(
                '/api/v1/projects',
                projectAccessRoutes({
                    auth: identity.auth,
                    store,
                    clock,
                    ids,
                    clientIp,
                    onEvent: identity.projects.onAccessEvent
                })
            )
            app.route(
                '/api/v1/projects',
                configRoutes({
                    auth: identity.auth,
                    store,
                    roles: store,
                    clock,
                    ids,
                    connections,
                    keptSecrets: keptSecretNames(store, identity.connections?.registry),
                    ownSecrets: ownSecretValues(store, identity.connections?.registry),
                    checks,
                    clientIp,
                    onEvent: identity.projects.onConfigEvent,
                    log
                })
            )

            // Its values are sealed with the vault that seals a connection's.
            if (identity.connections) {
                const { vault, registry, onEvent } = identity.connections

                app.route(
                    '/api/v1/projects',
                    projectSecretRoutes({
                        auth: identity.auth,
                        store,
                        vault: projectSecretVault(vault),
                        clock,
                        ids,
                        clientIp,
                        ...(registry && { registry }),
                        ...(onEvent && { onEvent })
                    })
                )
            }

            const configTools = { auth: identity.auth, store, roles: store, clock }
            app.route('/api/v1/projects', tagTestRoutes(configTools))
            app.route(
                '/api/v1/projects',
                snippetRoutes({ ...configTools, snippets: EXECUTOR_SNIPPETS, checks: EXECUTOR_CHECKS })
            )

            if (identity.projects.releases) {
                app.route(
                    '/api/v1',
                    releaseReadRoutes({
                        auth: identity.auth,
                        projects: store,
                        releases: identity.projects.releases,
                        log: log ?? consoleLog
                    })
                )
            }
        }

        if (identity.connections) {
            app.route(
                '/api/v1/connections',
                connectionRoutes({
                    auth: identity.auth,
                    baseUrl,
                    ...identity.connections,
                    clientIp,
                    ...(lists && { lists })
                })
            )
        }

        if (identity.links) {
            app.route('/api/v1/links', linkRoutes({ auth: identity.auth, ...identity.links }))
        }

        if (identity.runStart) {
            app.route('/api/v1/runs', runStartRoutes({ auth: identity.auth, ...identity.runStart, clientIp }))
        }

        if (identity.dryRun) {
            app.route('/api/v1/projects', dryRunRoutes({ auth: identity.auth, ...identity.dryRun, checks }))
        }

        if (identity.ruleTest) {
            app.route('/api/v1/projects', ruleTestRoutes({ auth: identity.auth, ...identity.ruleTest }))
        }

        if (identity.routeTest) {
            app.route('/api/v1/projects', routeTestRoutes({ auth: identity.auth, ...identity.routeTest }))
        }
        if (identity.channelTest) {
            app.route(
                '/api/v1/projects',
                channelTestRoutes({ auth: identity.auth, baseUrl, clientIp, ...identity.channelTest })
            )
        }

        if (identity.setupChecklist) {
            const ports = { ...identity.setupChecklist, checks, ...(lists && { lists }) }
            const options = { auth: identity.auth, ...ports }
            app.route('/api/v1/projects', setupChecklistRoutes(options))
        }

        if (identity.releaseActions) {
            app.route(
                '/api/v1',
                releaseActionRoutes({ auth: identity.auth, ...identity.releaseActions, checks })
            )
        }

        // Before the run callbacks below, whose token check would otherwise answer a run's own path.
        if (identity.runReads) {
            app.route('/api/v1', runReadRoutes({ auth: identity.auth, ...identity.runReads }))
        }

        if (identity.overview) {
            app.route('/api/v1/overview', overviewRoutes({ auth: identity.auth, ...identity.overview }))
        }

        // Before the run callbacks below, whose token check would otherwise answer this path.
        if (identity.runDecisions) {
            app.route(
                '/api/v1/runs',
                runDecisionRoutes({ auth: identity.auth, ...identity.runDecisions, clientIp })
            )
        }

        // Before the run callbacks too: a session's `finish` shares their path.
        if (identity.runWork) {
            const routes = {
                auth: identity.auth,
                signedIn,
                callbacks: runs !== undefined,
                ...identity.runWork,
                clientIp
            }
            app.route('/api/v1/runs', runWorkRoutes(routes))
        }

        app.route('/api/v1/org/members', memberRoutes({ auth: identity.auth }))

        if (identity.live) {
            const sessionCookie = sessionCookieName(baseUrl)
            app.route('/api/v1/events', liveRoutes({ auth: identity.auth, sessionCookie, ...identity.live }))
        }

        if (identity.invitations) {
            const routes = { auth: identity.auth, baseUrl, clientIp, ...identity.invitations }
            app.route('/api/v1/org/invitations', orgInvitationRoutes(routes))
            app.route('/api/v1/invitations', invitationRoutes(routes))
        }

        if (identity.audit) {
            app.route('/api/v1', auditRoutes({ auth: identity.auth, ...identity.audit }))
        }

        if (identity.tokens) {
            if (identity.tokens.releases) {
                app.route(
                    '/api/v1/projects',
                    releaseRoutes({
                        tokens: identity.tokens.ports,
                        projects: identity.tokens.projects,
                        releases: identity.tokens.releases,
                        clientIp,
                        limit: identity.tokens.announceLimit,
                        onEvent: identity.tokens.onReleaseEvent,
                        byHand:
                            identity.projects &&
                            releaseByHand({
                                auth: identity.auth,
                                signedIn,
                                roles: identity.projects.store,
                                projects: identity.tokens.projects,
                                releases: identity.tokens.releases,
                                clientIp,
                                onEvent: identity.tokens.onReleaseEvent
                            })
                    })
                )
            }
            app.route(
                '/api/v1/tokens',
                tokenRoutes({
                    auth: identity.auth,
                    ports: identity.tokens.ports,
                    projects: identity.tokens.projects,
                    clientIp,
                    onEvent: identity.tokens.onEvent
                })
            )
        }
    }

    if (runs) {
        app.route(
            '/api/v1/runs',
            runCallbackRoutes(runs, {
                clock: options.clock ?? { now: () => new Date() },
                clientIp: identity?.clientIp ?? (() => null)
            })
        )
    }

    return app
}
