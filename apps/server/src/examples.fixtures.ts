// SPDX-License-Identifier: Apache-2.0
// For the tests of the projects under examples/: each is installed as a person installs it, over HTTP, on a
// real SQLite store, with runs wired as composeRuns wires them. Only GitHub, Google Chat, the vault and the
// people who sign in are fakes.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApiTokens, SESSION } from '@grantgate/auth'
import { createTestContext, fakeGitHub, fakeGoogleChat, linkIn } from '@grantgate/connector-sdk/testing'
import { RELEASE_CARD_JOB, RUN_CARD_JOB, uuidv7Generator } from '@grantgate/core'
import { type ConnectionRow, openSqlite } from '@grantgate/db'
import { expect } from 'vitest'
import { createApp } from './app.ts'
import { fakeAuth, type Person } from './auth.fixtures.ts'
import { type ConnectorRuntimeOptions, connectorContext, memoryKv } from './connector-runtime.ts'
import { MODULES } from './connectors.ts'
import { createJobRunner } from './jobs.ts'
import { LEGACY_SECRET_NAME } from './legacy-release-routes.ts'
import { createLinkTokens } from './link-token.ts'
import { releaseCardHandler } from './release-cards.ts'
import { runCardScan } from './run-card-scan.ts'
import { runCardHandler } from './run-cards.ts'
import { composeRuns } from './run-composition.ts'
import { RECONCILE_SCAN_MS } from './run-reconcile-scan.ts'
import { createScheduler } from './scheduler.ts'
import { createSecretVault } from './secret-vault.ts'

export const BASE = 'https://grant.acme.example'
export const SPACE = 'spaces/AAAAAAAA'
export const OWNER_EMAIL = 'owner@acme.test'
const LEGACY_SECRET = 'correct-horse-battery-staple-correct-horse'

/** The repositories the examples name, each workflow taking what its action sends and nothing more. */
const WORKFLOW = { inputs: ['release_tag', 'requested_by'] }
const CHOSEN = { inputs: ['release_tag', 'requested_by', 'action'] }
const REPOS = {
    'acme/web': {
        installationId: 41,
        workflows: {
            'ship.yml': WORKFLOW,
            // As the built-in templates name theirs.
            'deploy.yml': { inputs: ['release_tag', 'image', 'target', 'requested_by', 'grant_context'] },
            'publish-site.yml': { inputs: ['release_tag', 'requested_by', 'grant_context'] },
            'deploy-prod.yml': { inputs: ['release_tag', 'requested_by', 'action', 'grant_context'] }
        }
    },
    'acme/app': { installationId: 42, workflows: { 'ship.yml': CHOSEN } },
    'acme/shop': {
        installationId: 43,
        defaultBranch: 'trunk',
        workflows: { 'ship-web.yml': WORKFLOW, 'ship-mobile.yml': CHOSEN }
    }
}
export const EXAMPLES = ['acme-web', 'acme-app', 'acme-shop'] as const
export type Example = (typeof EXAMPLES)[number]

/** A JSON answer, read loosely: the tests say which fields they expect. */
export const json = async (response: Response) => (await response.json()) as Record<string, any>

export const envelopeOf = (name: Example) =>
    JSON.parse(readFileSync(new URL(`../../../examples/${name}.json`, import.meta.url), 'utf8')) as {
        document: { actions: unknown[] }
    }

/** As REPOS, where every workflow also takes the input that lets it report back. */
const reporting = () =>
    Object.fromEntries(
        Object.entries(REPOS).map(([name, repo]) => [
            name,
            {
                ...repo,
                workflows: Object.fromEntries(
                    Object.entries(repo.workflows).map(([file, { inputs }]) => [
                        file,
                        { inputs: [...inputs, 'grant_context'] }
                    ])
                )
            }
        ])
    )

/**
 * One server with an organization, its owner, and a GitHub and a Google Chat connection. `runActions` is
 * what main.ts gives its cards and its hooks. `reports`: the action of this id takes its result from its
 * workflow, as a team that moved on from `provider_status` sets it. `runners`: the addresses every action's
 * run list names instead of the example's roles.
 */
export async function startServer({
    runActions = false,
    reports = '',
    runners = [] as string[],
    colleague = false
} = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'grant-examples-'))
    const store = openSqlite(join(dir, 'grant.db'))
    const clock = { now: () => new Date() }
    const ids = uuidv7Generator(clock)
    const orgId = ids.next()
    const owner = ids.next()
    const signedInAt = new Date()
    const sessionId = ids.next()
    const people = new Map<string, Person>([
        [owner, { id: owner, active: orgId, roles: { [orgId]: 'owner' }, signedInAt }]
    ])
    // What a run is checked against is in the database: the owner, their membership and their session.
    // biome-ignore lint/suspicious/noExplicitAny: Store exposes the dialect-specific auth database as unknown.
    const authDb = store.authDatabase.db as any
    const insert = (name: string, values: object) =>
        authDb
            .insert(store.authDatabase.schema[name] as never)
            .values(values)
            .run()
    const stamps = { createdAt: signedInAt, updatedAt: signedInAt }

    insert('auth_organization', { id: orgId, name: 'Acme', slug: 'acme', createdAt: signedInAt })
    insert('auth_user', { id: owner, name: 'Owner', email: OWNER_EMAIL, emailVerified: true, ...stamps })
    insert('auth_member', {
        id: ids.next(),
        organizationId: orgId,
        userId: owner,
        role: 'owner',
        createdAt: signedInAt
    })
    insert('auth_session', {
        id: sessionId,
        userId: owner,
        token: sessionId,
        activeOrganizationId: orgId,
        expiresAt: new Date(signedInAt.getTime() + SESSION.idleSeconds * 1000),
        ...stamps
    })
    /** The session of each person who is signed in, by who it is. */
    const sessions = new Map([[owner, sessionId]])

    // A second admin, for what one person may not both write and approve.
    const second = ids.next()
    if (colleague) {
        const session = ids.next()
        const email = 'colleague@acme.test'
        people.set(second, { id: second, active: orgId, roles: { [orgId]: 'admin' }, signedInAt })
        sessions.set(second, session)
        insert('auth_user', { id: second, name: 'Colleague', email, emailVerified: true, ...stamps })
        insert('auth_member', {
            id: ids.next(),
            organizationId: orgId,
            userId: second,
            role: 'admin',
            createdAt: signedInAt
        })
        insert('auth_session', {
            id: session,
            userId: second,
            token: session,
            activeOrganizationId: orgId,
            expiresAt: new Date(signedInAt.getTime() + SESSION.idleSeconds * 1000),
            ...stamps
        })
    }

    const logs: { fields: object; message: string }[] = []
    const record = (fields: object, message: string) => logs.push({ fields, message })
    const chat = await fakeGoogleChat({ hookUrl: `${BASE}/hooks/c`, spaces: [SPACE], now: clock.now })
    const github = await fakeGitHub({ repos: reports ? reporting() : REPOS, now: clock.now })
    const projectVault = createSecretVault([Buffer.alloc(32, 5).toString('base64')])
    const shimVault = createSecretVault([Buffer.alloc(32, 7).toString('base64')])
    const connect = async (kind: 'github' | 'google_chat', config: Record<string, unknown>) => {
        const id = ids.next()

        await store.createConnection({
            id,
            orgId,
            kind,
            name: `Acme ${kind}`,
            config,
            connectorVersion: '0.0.0',
            createdBy: owner,
            now: clock.now(),
            secrets: []
        })
        return id
    }
    const connections = {
        CONNECTION_GITHUB: await connect('github', { apiUrl: github.url, clientId: github.clientId }),
        CONNECTION_GOOGLE_CHAT: await connect('google_chat', { signer: chat.addonSigner })
    }
    const secrets: Record<string, string> = {
        SERVICE_ACCOUNT_KEY: chat.serviceAccount.json,
        PRIVATE_KEY: github.privateKeyPkcs1Pem
    }
    const logger = (message: string, fields: object = {}) => logs.push({ fields, message })
    const runtime: ConnectorRuntimeOptions = {
        store: {
            readProjectSecret: (scope, place) => store.readProjectSecret(scope, place),
            readConnectionSecret: async (scope, connectionId, name) => {
                const connection = await store.getConnection(scope, connectionId)
                const sealed = { id: name, name, version: 1, ciphertext: '', wrappedDek: '', kekId: '' }

                return (
                    connection && {
                        connectionRowVersion: connection.rowVersion,
                        secret: secrets[name] === undefined ? null : { ...sealed, fingerprint: '' }
                    }
                )
            }
        },
        // A project's value is sealed for real, as the routes keep it; a connection's is stood in for.
        vault: {
            open: (slot, sealed) =>
                slot.scope ? projectVault.open(slot, sealed) : (secrets[slot.secretId] as string)
        },
        http: createTestContext({ fakes: [...chat.servers, github] }).http,
        baseUrl: BASE,
        clock,
        log: { debug: logger, info: logger, warn: logger, error: logger },
        kv: memoryKv(clock)
    }
    const fake = fakeAuth(people)
    // A guarded write takes a session only by an id as the database keeps them, and finds its row.
    const auth: typeof fake = {
        ...fake,
        async getSession(headers) {
            const read = await fake.getSession(headers)

            if (read.session) read.session.session.id = sessions.get(read.session.user.id) as string
            return read
        }
    }
    // The queue's clock runs a little ahead, so that what was just queued is due, and is moved on to scan.
    let ahead = 10_000
    const queueClock = { now: () => new Date(Date.now() + ahead) }
    const runLog = { warn: record, error: record }
    const composed = composeRuns({ role: 'all', store, runtime, clock: queueClock, ids, log: runLog })
    const tokens = createLinkTokens({ masterKeys: [Buffer.alloc(32, 7).toString('base64')], clock, ids })
    const scheduler = createScheduler({ tasks: composed.tasks, clock: queueClock, log: runLog })
    const app = createApp({
        version: '0.0.0-test',
        baseUrl: BASE,
        runs: composed.callbacks,
        identity: {
            hooks: {
                store,
                runtime,
                tokens,
                baseUrl: BASE,
                runActions,
                clock,
                log: { info: record, ...runLog }
            },
            links: { store, tokens },
            runStart: { store, clock, ids },
            runDecisions: { store, clock, ids, log: runLog },
            runWork: { store, clock, log: runLog },
            auth,
            setup: {
                setup: store,
                tokens: {
                    issue: async () => ({ token: '', hash: '' }),
                    isWellFormed: () => false,
                    hash: async () => '',
                    verify: async () => false
                },
                clock,
                ids
            },
            providers: [],
            passkey: false,
            projects: { store, clock, ids, releases: store },
            setupChecklist: { store, roles: store, clock },
            releaseActions: { store, clock, log: runLog },
            tokens: {
                ports: { apiTokens: store, tokens: createApiTokens(), clock, ids },
                projects: store,
                releases: { releases: store, clock, ids }
            },
            legacyRelease: {
                organization: 'acme',
                store,
                vault: shimVault,
                releases: { releases: store, clock, ids },
                log: { info: record, ...runLog }
            }
        }
    })
    // As a server that has had run cards on from the start: what a run does from here on is news.
    await store.runCardsSince()

    /** Requests as the dashboard sends them, signed in as `person`. */
    const as =
        (person: string) =>
        (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
            app.request(`${BASE}/api/v1${path}`, {
                method,
                headers: {
                    cookie: `__Host-grant_session=${person}`,
                    origin: BASE,
                    'content-type': 'application/json',
                    ...headers
                },
                ...(body !== undefined && { body: JSON.stringify(body) })
            })
    const asOwner = as(owner)

    /**
     * Imports an example under its own slug, publishes it, and makes the CI token its pipeline announces with.
     * No action of an example sends `grant_context`, as their workflows take no such input, so each is warned
     * of at publish: only github.com can then tell which run was started. Nothing else may be said.
     */
    async function install(name: Example, { rerun }: { rerun?: string } = {}) {
        const envelope = envelopeOf(name)
        const actions = envelope.document.actions as Array<{
            id: string
            result: { mode: string }
            executor: { config: { includeGrantContext: boolean } }
            guards: { run: { roles: string[]; users: string[] } }
            rerun?: string
        }>
        for (const action of rerun ? actions : []) action.rerun = rerun as string
        for (const action of runners.length ? actions : []) action.guards.run = { roles: [], users: runners }
        for (const action of actions.filter(({ id }) => id === reports)) {
            action.result.mode = 'callback'
            action.executor.config.includeGrantContext = true
        }
        const warned = actions
            .filter(({ id }) => id !== reports)
            .map(() => 'executor.github.correlation_needs_context')
        const imported = await asOwner('POST', '/projects/import', {
            envelope,
            project: { slug: name, name },
            bindings: { ...connections, CHAT_SPACE: SPACE },
            reviewedRisks: true
        })
        const made = await json(imported)

        expect({ status: imported.status, errors: made.errors }).toEqual({ status: 201, errors: [] })
        expect(made.warnings.map((warning: { code: string }) => warning.code)).toEqual(warned)

        const published = await asOwner(
            'POST',
            `/projects/${name}/config/publish`,
            { acknowledgeWarnings: true },
            { 'if-match': imported.headers.get('etag') as string }
        )

        expect(await json(published)).toMatchObject({ status: 'published', number: 1 })

        const issued = await asOwner('POST', '/tokens', { project: name, name: 'ci' })
        const { token } = await json(issued)

        const projectId = made.project.id as string

        return {
            projectId,
            /** A button of the release's card pressed, as the dashboard sends it. */
            press: async (release: { id: string; revision: number }, actionId: string) => {
                const revision = await store.getPublished(projectId)

                return asOwner(
                    'POST',
                    '/runs',
                    {
                        releaseId: release.id,
                        releaseRevision: release.revision,
                        rev: revision?.id,
                        actionId,
                        environmentId: 'production'
                    },
                    { 'idempotency-key': ids.next(), 'x-grant-confirm': 'yes' }
                )
            },
            /** POST …/releases, as a pipeline sends it. */
            announce: (body: Record<string, unknown>) =>
                app.request(`${BASE}/api/v1/projects/${name}/releases`, {
                    method: 'POST',
                    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
                    body: JSON.stringify(body)
                })
        }
    }

    /** How a pipeline of the older bot sends what became of its deploy, once its repository is mapped. */
    async function deployResult(project: Example, body: Record<string, unknown>) {
        const repository = project.replace('-', '/')
        const secretId = ids.next()

        await store.saveLegacyShimSetting(
            { orgId },
            {
                secretName: LEGACY_SECRET_NAME,
                repositories: { [repository]: { project, artifactField: {} } }
            },
            clock.now()
        )
        await store.writeOrgSecret(
            { orgId },
            {
                id: secretId,
                name: LEGACY_SECRET_NAME,
                version: 1,
                ...shimVault.seal({ orgId, secretId, version: 1 }, LEGACY_SECRET)
            },
            owner,
            clock.now()
        )
        const response = await app.request(`${BASE}/internal/release`, {
            method: 'POST',
            body: JSON.stringify({ secret: LEGACY_SECRET, kind: 'deploy-result', repository, ...body })
        })

        return json(response)
    }

    /** Every card job that is due, to its end. */
    async function postCards() {
        const cards = {
            store,
            notifierFor: (connection: ConnectionRow, signal: AbortSignal) => {
                const module = MODULES.get(connection.kind)
                const notifier = module?.create(connectorContext(runtime, connection, signal)).notifier
                const manifest = module?.manifest.notifier

                return notifier && manifest ? { notifier, manifest } : undefined
            },
            baseUrl: BASE,
            runActions,
            clock,
            ids,
            log: { info: record, ...runLog }
        }
        const runner = createJobRunner({
            store,
            handlers: {
                [RELEASE_CARD_JOB]: releaseCardHandler(cards),
                [RUN_CARD_JOB]: runCardHandler(cards)
            },
            worker: ids.next(),
            concurrency: 4,
            pollMs: 1,
            clock,
            log: { warn: record, error: record }
        })

        while (await runner.poll()) await runner.idle()
    }

    /** What the scan for run cards queues of the runs that changed, and every card job then due. */
    async function tellRuns() {
        await runCardScan({ store, ids }).run(clock.now())
        await postCards()
    }

    /** Every run job that is due, and those they queue, to their end. */
    async function work() {
        const runner = createJobRunner({
            store,
            handlers: composed.handlers,
            worker: ids.next(),
            concurrency: 4,
            pollMs: 1,
            clock: queueClock,
            log: runLog,
            random: () => 0
        })

        for (let claimed = 1; claimed > 0; ) {
            claimed = await runner.poll()
            await runner.idle()
        }
    }

    /**
     * A button of a card in Chat pressed: Chat sends what the button carries to where it says, and the person
     * who pressed is answered in words, with a link.
     */
    async function pressInChat({ url, parameters, message }: CardButton) {
        const event = chat.addonEvent('button', {
            user: { name: 'users/1001', displayName: 'Owner' },
            parameters,
            message
        })
        const token = await chat.idToken({ email: chat.addonSigner, email_verified: true, aud: url })
        const answered = await app.request(url, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify(event)
        })
        const sent = await json(answered)

        const answer = sent.hostAppDataAction.chatDataAction.createMessageAction.message

        return { text: answer.text as string, link: linkIn(answer) }
    }

    /** What the confirm page does with a link: reads what it is for, and starts that. */
    async function confirm(link: string): ReturnType<typeof json> {
        const read = await json(await asOwner('GET', `/links/${link.slice(`${BASE}/l/`.length)}`))
        const response = await asOwner(
            'POST',
            '/runs',
            {
                releaseId: read.release.id,
                releaseRevision: read.pressedRevision,
                rev: read.configRevisionId,
                actionId: read.action.id,
                environmentId: read.environment.id
            },
            { 'idempotency-key': ids.next(), 'x-grant-confirm': 'yes' }
        )

        return { http: response.status, ...(await json(response)) }
    }

    return {
        store,
        orgId,
        connections,
        asOwner,
        asColleague: as(second),
        pressInChat,
        confirm,
        logs,
        github,
        work,
        /** A scan's interval on, with every run due for a look at its provider. */
        async look() {
            // The database's clock cannot be moved, so what a scan compares with it is.
            authDb.$client.prepare("UPDATE run SET next_reconcile_at = '2000-01-01T00:00:00.000Z'").run()
            ahead += RECONCILE_SCAN_MS
            await scheduler.tick()
            await work()
        },
        /** What the fake Chat holds: every message, as it now is. */
        messages: chat.messages,
        install,
        postCards,
        tellRuns,
        deployResult,
        async close() {
            await store.close()
            rmSync(dir, { recursive: true, force: true })
        }
    }
}

export type ExampleServer = Awaited<ReturnType<typeof startServer>>

/** What a posted card shows: its title and subtitle, its labelled values and its buttons’ words. */
export function shown(message: ExampleServer['messages'][number] | undefined) {
    const card = (message?.body as any)?.cardsV2?.[0]?.card
    const widgets: any[] = (card?.sections ?? []).flatMap((section: any) => section.widgets ?? [])

    return {
        title: card?.header?.title as string | undefined,
        subtitle: card?.header?.subtitle as string | undefined,
        facts: Object.fromEntries(
            widgets
                .filter((widget) => widget.decoratedText)
                .map((widget) => [widget.decoratedText.topLabel, widget.decoratedText.text])
        ) as Record<string, string>,
        buttons: widgets.flatMap((widget) =>
            (widget.buttonList?.buttons ?? []).map((button: any) => button.text as string)
        )
    }
}

export interface CardButton {
    label: string
    /** Filled, as the recommended button is. */
    filled: boolean
    /** Where Chat sends a press of it. */
    url: string
    /** The name of the message that carries it, which a press names too. */
    message: string
    parameters: Record<string, string>
}

/** The buttons of a posted card that can be pressed, those that only open an address left out. */
export function pressable(message: ExampleServer['messages'][number] | undefined): CardButton[] {
    const card = (message?.body as any)?.cardsV2?.[0]?.card

    return (card?.sections ?? [])
        .flatMap((section: any) => section.widgets ?? [])
        .flatMap((widget: any) => widget.buttonList?.buttons ?? [])
        .filter((button: any) => button.onClick.action)
        .map((button: any) => ({
            label: button.text,
            filled: button.type === 'FILLED',
            url: button.onClick.action.function,
            message: message?.name as string,
            parameters: Object.fromEntries(
                button.onClick.action.parameters.map(({ key, value }: any) => [key, value])
            )
        }))
}
