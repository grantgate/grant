// SPDX-License-Identifier: Apache-2.0
// For the tests of the projects under examples/: each is installed as a person installs it, over HTTP, on a
// real SQLite store. Only Google Chat, the vault and the people who sign in are fakes.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApiTokens } from '@grantgate/auth'
import { createTestContext, fakeGoogleChat } from '@grantgate/connector-sdk/testing'
import { RELEASE_CARD_JOB, uuidv7Generator } from '@grantgate/core'
import { openSqlite } from '@grantgate/db'
import { expect } from 'vitest'
import { createApp } from './app.ts'
import { fakeAuth, type Person } from './auth.fixtures.ts'
import { type ConnectorRuntimeOptions, connectorContext, memoryKv } from './connector-runtime.ts'
import { MODULES } from './connectors.ts'
import { createJobRunner } from './jobs.ts'
import { releaseCardHandler } from './release-cards.ts'

export const BASE = 'https://grant.acme.example'
export const SPACE = 'spaces/AAAAAAAA'
export const EXAMPLES = ['acme-web', 'acme-app'] as const
export type Example = (typeof EXAMPLES)[number]

/** A JSON answer, read loosely: the tests say which fields they expect. */
export const json = async (response: Response) => (await response.json()) as Record<string, any>

export const envelopeOf = (name: Example) =>
    JSON.parse(readFileSync(new URL(`../../../examples/${name}.json`, import.meta.url), 'utf8')) as {
        document: { actions: unknown[] }
    }

/** One server with an organization, its owner, and a GitHub and a Google Chat connection. */
export async function startServer() {
    const dir = mkdtempSync(join(tmpdir(), 'grant-examples-'))
    const store = openSqlite(join(dir, 'grant.db'))
    const clock = { now: () => new Date() }
    const ids = uuidv7Generator(clock)
    const orgId = ids.next()
    const owner = ids.next()
    const people = new Map<string, Person>([
        [owner, { id: owner, active: orgId, roles: { [orgId]: 'owner' } }]
    ])
    const logs: { fields: object; message: string }[] = []
    const record = (fields: object, message: string) => logs.push({ fields, message })
    const chat = await fakeGoogleChat({ hookUrl: `${BASE}/hooks/c`, spaces: [SPACE], now: clock.now })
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
        CONNECTION_GITHUB: await connect('github', { clientId: 'Iv1.acme' }),
        CONNECTION_GOOGLE_CHAT: await connect('google_chat', { signer: chat.addonSigner })
    }
    const secrets: Record<string, string> = { SERVICE_ACCOUNT_KEY: chat.serviceAccount.json }
    const logger = (message: string, fields: object = {}) => logs.push({ fields, message })
    const runtime: ConnectorRuntimeOptions = {
        store: {
            readConnectionSecret: async (_scope, _connectionId, name) =>
                secrets[name] === undefined
                    ? undefined
                    : {
                          id: name,
                          name,
                          version: 1,
                          ciphertext: '',
                          wrappedDek: '',
                          kekId: '',
                          fingerprint: ''
                      }
        },
        vault: { open: ({ secretId }) => secrets[secretId] as string },
        http: createTestContext({ fakes: chat.servers }).http,
        baseUrl: BASE,
        clock,
        log: { debug: logger, info: logger, warn: logger, error: logger },
        kv: memoryKv(clock)
    }
    const app = createApp({
        version: '0.0.0-test',
        baseUrl: BASE,
        identity: {
            auth: fakeAuth(people),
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
            tokens: {
                ports: { apiTokens: store, tokens: createApiTokens(), clock, ids },
                projects: store,
                releases: { releases: store, clock, ids }
            }
        }
    })

    /** A request as the dashboard sends it, signed in as the owner. */
    const asOwner = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
        app.request(`${BASE}/api/v1${path}`, {
            method,
            headers: {
                cookie: `__Host-grant_session=${owner}`,
                origin: BASE,
                'content-type': 'application/json',
                ...headers
            },
            ...(body !== undefined && { body: JSON.stringify(body) })
        })

    /**
     * Imports an example under its own slug, publishes it, and makes the CI token its pipeline announces with.
     * No action of an example sends `grant_context`, as their workflows take no such input, so each is warned
     * of at publish: only github.com can then tell which run was started. Nothing else may be said.
     */
    async function install(name: Example) {
        const envelope = envelopeOf(name)
        const warned = envelope.document.actions.map(() => 'executor.github.correlation_needs_context')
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

        return {
            projectId: made.project.id as string,
            /** POST …/releases, as a pipeline sends it. */
            announce: (body: Record<string, unknown>) =>
                app.request(`${BASE}/api/v1/projects/${name}/releases`, {
                    method: 'POST',
                    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
                    body: JSON.stringify(body)
                })
        }
    }

    /** Every card job that is due, to its end. */
    async function postCards() {
        const runner = createJobRunner({
            store,
            handlers: {
                [RELEASE_CARD_JOB]: releaseCardHandler({
                    store,
                    notifierFor: (connection, signal) => {
                        const module = MODULES.get(connection.kind)
                        const notifier = module?.create(
                            connectorContext(runtime, connection, signal)
                        ).notifier
                        const manifest = module?.manifest.notifier

                        return notifier && manifest ? { notifier, manifest } : undefined
                    },
                    baseUrl: BASE,
                    clock,
                    ids,
                    log: { warn: record, info: record }
                })
            },
            worker: ids.next(),
            concurrency: 4,
            pollMs: 1,
            clock,
            log: { warn: record, error: record }
        })

        while (await runner.poll()) await runner.idle()
    }

    return {
        store,
        orgId,
        logs,
        /** What the fake Chat holds: every message, as it now is. */
        messages: chat.messages,
        install,
        postCards,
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
