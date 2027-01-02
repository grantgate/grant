// SPDX-License-Identifier: Apache-2.0
// A project's own address for a webhook channel: where a card goes with it, what is never asked of the
// project, what a failure may say, and what a test of the connection finds of it. The real Google Chat
// connector, against its fake.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { googleChat } from '@grantgate/connector-google-chat'
import { ConnectorError, type ConnectorModule, type Notifier } from '@grantgate/connector-sdk'
import { createTestContext, fakeGoogleChat } from '@grantgate/connector-sdk/testing'
import { uuidv7Generator } from '@grantgate/core'
import { type ConnectionChannel, openSqlite } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cardNotifiers } from './card-notifier.ts'
import {
    type ConnectorRuntimeOptions,
    memoryKv,
    OWN_READS_MS,
    TEST_TIMEOUT_MS,
    testConnection
} from './connector-runtime.ts'
import { logFields } from './error-text.ts'
import { projectSecretVault } from './project-secret-vault.ts'
import { createSecretVault } from './secret-vault.ts'

const ids = uuidv7Generator()
const vault = createSecretVault([Buffer.alloc(32, 9).toString('base64')])
const now = new Date('2026-12-20T10:00:00Z')
const clock = { now: () => now }
const signal = new AbortController().signal
const message = { body: { cardsV2: [] }, warnings: [], buttons: [] }

let dir: string
let store: ReturnType<typeof openSqlite>
let chat: Awaited<ReturnType<typeof fakeGoogleChat>>
let runtime: ConnectorRuntimeOptions
let logged: { message: string; fields?: unknown }[]
const org = ids.next()
const connectionId = ids.next()
/** A project that keeps values of its own, and one that keeps none. */
const [web, other] = [ids.next(), ids.next()]

const connection = async () => {
    const row = await store.getConnection({ orgId: org }, connectionId)
    if (!row) throw new Error('no connection')

    return row
}

/** A value of `web`'s own, sealed as the routes seal one. */
async function keep(name: string, value: string, sealed?: { ciphertext: string }) {
    const id = ids.next()
    const place = { orgId: org, projectId: web, connectionId, name, secretId: id, version: 1 }
    const result = await store.writeProjectSecret(
        { orgId: org },
        {
            projectId: web,
            connectionId,
            connectionRowVersion: 1,
            secret: { id, name, version: 1, ...projectSecretVault(vault).sealFor(place, value), ...sealed },
            by: ids.next(),
            now
        }
    )

    expect(result).toBe('written')
}

beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'grant-channel-secrets-'))
    store = openSqlite(join(dir, 'grant.db'))
    chat = await fakeGoogleChat({
        hookUrl: 'https://grant.example.com/hooks/c',
        spaces: ['spaces/APP', 'spaces/SHARED', 'spaces/OWN', 'spaces/TRAP'],
        now: clock.now
    })
    logged = []
    const log = (text: string, fields?: unknown) => logged.push({ message: text, fields })
    runtime = {
        store,
        vault,
        http: createTestContext({ fakes: chat.servers }).http,
        baseUrl: 'https://grant.example.com',
        clock,
        log: { debug: log, info: log, warn: log, error: log },
        kv: memoryKv(clock)
    }
    const shared = (name: string, value: string) => {
        const id = ids.next()

        return { id, name, version: 1, ...vault.seal({ orgId: org, secretId: id, version: 1 }, value) }
    }
    await store.createConnection({
        id: connectionId,
        orgId: org,
        kind: 'google_chat',
        name: 'Chat',
        config: {},
        connectorVersion: '0.0.0',
        createdBy: ids.next(),
        now,
        secrets: [
            shared('SERVICE_ACCOUNT_KEY', chat.serviceAccount.json),
            shared('ROOM_HOOK', chat.webhookUrl('spaces/SHARED'))
        ]
    })
    for (const [id, slug] of [
        [web, 'web'],
        [other, 'other']
    ] as const) {
        await store.createProject({ id, orgId: org, slug, name: slug, now })
    }
})

afterEach(async () => {
    await store.close()
    rmSync(dir, { recursive: true, force: true })
})

/** The card notifier for a send to the webhook channel of a project whose target is `name`. */
async function notifierFor(name?: string, projectId = web, modules?: ReadonlyMap<string, ConnectorModule>) {
    const found = cardNotifiers(runtime, modules ?? new Map([['google_chat', googleChat]]))(
        await connection(),
        signal,
        name === undefined ? undefined : { projectId, name }
    )
    if (!found) throw new Error('no notifier')

    return found
}

const post = async (notifier: Notifier, address: string, mode: 'app' | 'webhook' = 'webhook') =>
    (await notifier.post({ mode, address }, message)).name as string
const spaceOf = (name: string) => name.split('/messages/')[0]
const failureOf = (work: Promise<unknown>) =>
    work.then(
        () => {
            throw new Error('it did not fail')
        },
        (error: unknown) => error as ConnectorError
    )

describe('where a card of a webhook channel goes', () => {
    it('is the project’s own address where it keeps one, else the connection’s', async () => {
        await keep('ROOM_HOOK', chat.webhookUrl('spaces/OWN'))

        expect(spaceOf(await post((await notifierFor('ROOM_HOOK')).notifier, 'ROOM_HOOK'))).toBe('spaces/OWN')
        expect(spaceOf(await post((await notifierFor('ROOM_HOOK', other)).notifier, 'ROOM_HOOK'))).toBe(
            'spaces/SHARED'
        )
        // A send to no webhook channel asks the project for nothing.
        expect(spaceOf(await post((await notifierFor()).notifier, 'ROOM_HOOK'))).toBe('spaces/SHARED')
    })

    it('asks the project for the channel’s name only: the app’s key stays the connection’s', async () => {
        // A value under that very name, which would be signed in with if the project were asked.
        await keep('SERVICE_ACCOUNT_KEY', chat.webhookUrl('spaces/TRAP'))
        await keep('ROOM_HOOK', chat.webhookUrl('spaces/OWN'))
        const { notifier } = await notifierFor('ROOM_HOOK')

        expect(spaceOf(await post(notifier, 'spaces/APP', 'app'))).toBe('spaces/APP')

        // Nor when a channel names it: a name the connector declares is never the project's.
        const named = (await notifierFor('SERVICE_ACCOUNT_KEY')).notifier
        expect(await failureOf(post(named, 'SERVICE_ACCOUNT_KEY'))).toMatchObject({
            message: 'The secret SERVICE_ACCOUNT_KEY is not a Google Chat incoming webhook URL.'
        })
        expect(spaceOf(await post(named, 'spaces/APP', 'app'))).toBe('spaces/APP')
        expect(chat.messages.map(({ space }) => space)).toEqual(['spaces/APP', 'spaces/APP'])
    })

    it('reads no other name of the project’s, whatever the notifier asks for', async () => {
        await keep('ROOM_HOOK', chat.webhookUrl('spaces/OWN'))
        await keep('OTHER_HOOK', chat.webhookUrl('spaces/TRAP'))

        // The context of a send to ROOM_HOOK is not one for another channel's name.
        const { notifier } = await notifierFor('ROOM_HOOK')

        expect(await failureOf(post(notifier, 'OTHER_HOOK'))).toMatchObject({ code: 'auth_failed' })
        expect(chat.messages).toEqual([])
    })

    it('says where to set a name neither keeps', async () => {
        const { notifier } = await notifierFor('NEW_HOOK')

        expect(await failureOf(post(notifier, 'NEW_HOOK'))).toMatchObject({
            message: 'Neither the project nor the connection has a secret NEW_HOOK.',
            options: { retryable: false, sentToProvider: 'no' }
        })
    })

    it('sends nothing with a value it cannot open, and not to the connection’s address instead', async () => {
        await keep('ROOM_HOOK', 'x', { ciphertext: 'v1.nonce.broken' })
        const { notifier } = await notifierFor('ROOM_HOOK')

        expect(await failureOf(post(notifier, 'ROOM_HOOK'))).toMatchObject({
            message: expect.stringContaining("Grant could not open the project's secret ROOM_HOOK"),
            options: { sentToProvider: 'no' }
        })
        expect(chat.messages).toEqual([])
    })

    it('sends nothing once the connection is another than the one read', async () => {
        await keep('ROOM_HOOK', chat.webhookUrl('spaces/OWN'))
        const { notifier } = await notifierFor('ROOM_HOOK')
        const read = await connection()
        await store.updateConnection(
            { orgId: org },
            { id: connectionId, expectedRowVersion: read.rowVersion, name: 'Renamed', by: ids.next(), now }
        )

        expect(await failureOf(post(notifier, 'ROOM_HOOK'))).toMatchObject({
            message: 'The connection changed while this was being prepared, so nothing was sent.'
        })
        expect(chat.messages).toEqual([])
    })

    it('says and logs nothing of the address a failure quotes', async () => {
        const address = chat.webhookUrl('spaces/OWN')
        await keep('ROOM_HOOK', address)
        // A connector that quotes what it read, in what it throws and in what it logs.
        const quoting: ConnectorModule = {
            manifest: googleChat.manifest,
            create: (ctx) => ({
                notifier: {
                    ...(googleChat.create(ctx).notifier as Notifier),
                    async post(target) {
                        const url = await ctx.secrets.get(target.address)
                        ctx.log.warn(`Posting to ${url}`, { url })
                        throw new ConnectorError('invalid_request', `Refused: ${url}`, {
                            retryable: true,
                            sentToProvider: 'yes',
                            providerStatus: 400,
                            providerMessage: url,
                            retryAfterMs: 7,
                            hint: `Check ${url}`
                        })
                    }
                }
            })
        }
        const card = await notifierFor('ROOM_HOOK', web, new Map([['google_chat', quoting]]))
        const thrown = await failureOf(post(card.notifier, 'ROOM_HOOK'))
        const said = card.withheld?.(thrown) as ConnectorError

        expect(said).toMatchObject({
            code: 'invalid_request',
            message: 'The provider call failed, and what was said of it is withheld: it quoted a credential.',
            options: { retryable: true, sentToProvider: 'yes', providerStatus: 400, retryAfterMs: 7 }
        })
        const everything = JSON.stringify([said.message, said.options, said.cause, logFields(said), logged])
        expect(everything).not.toContain('tok-')
        expect(everything).not.toContain('AIza-')
        expect(logged.map((each) => each.message)).toContain(
            'A connector log line is withheld: it may quote a credential.'
        )
    })

    it('drops what the provider said where only that quotes the address', async () => {
        const address = chat.webhookUrl('spaces/OWN')
        await keep('ROOM_HOOK', address)
        const card = await notifierFor('ROOM_HOOK')
        // Read, as a send reads it.
        await post(card.notifier, 'ROOM_HOOK')

        const said = card.withheld?.(
            new ConnectorError('invalid_request', 'Refused.', {
                retryable: false,
                sentToProvider: 'yes',
                providerMessage: `No such url: ${address}`
            })
        ) as ConnectorError

        expect(said.message).toBe('Refused.')
        expect(said.options).toEqual({ retryable: false, sentToProvider: 'yes' })
    })

    it('keeps a failure that quotes nothing as it was said', async () => {
        const card = await notifierFor('ROOM_HOOK')
        const plain = new ConnectorError('not_found', 'No such space.', {
            retryable: false,
            sentToProvider: 'yes',
            providerMessage: 'Not found'
        })

        expect(card.withheld?.(plain)).toBe(plain)
        const bug = new TypeError('x')
        expect(card.withheld?.(bug)).toBe(bug)
    })
})

describe('a test of a connection whose channels read a project’s address', () => {
    const channel = (projectId: string, projectSlug: string, channelId: string, target = 'ROOM_HOOK') => ({
        projectId,
        projectSlug,
        channelId,
        mode: 'webhook',
        target
    })
    const run = async (channels: ConnectionChannel[]) => {
        const found = await testConnection(runtime, googleChat, await connection(), undefined, {
            connectionChannels: async () => channels
        })
        if (!found) throw new Error('no result')

        return found
    }
    const webhooks = (checks: { id: string; status: string; message: string }[]) =>
        checks.filter(({ id }) => id.startsWith('webhook:'))

    it('judges the channel by the project’s value, and the others by the connection’s', async () => {
        await keep('ROOM_HOOK', chat.webhookUrl('spaces/OWN'))

        const { checks } = await run([
            channel(other, 'other', 'releases'),
            channel(web, 'web', 'releases'),
            channel(web, 'web', 'alerts')
        ])

        expect(webhooks(checks)).toMatchObject([
            {
                id: 'webhook:ROOM_HOOK',
                status: 'ok',
                message: 'The webhook URL is set. Used by other/releases.'
            },
            {
                id: 'webhook:web:ROOM_HOOK',
                status: 'ok',
                message:
                    'The project web keeps its own webhook URL under ROOM_HOOK. Used by web/releases, web/alerts.'
            }
        ])
    })

    it('does not fail the connection for a name only the project keeps', async () => {
        await keep('WEB_HOOK', chat.webhookUrl('spaces/OWN'))

        const { checks } = await run([channel(web, 'web', 'releases', 'WEB_HOOK')])

        expect(webhooks(checks)).toMatchObject([{ id: 'webhook:web:WEB_HOOK', status: 'ok' }])
        // Where no project keeps it, the connection is judged to lack it, as before.
        const lacking = await run([channel(other, 'other', 'releases', 'WEB_HOOK')])
        expect(webhooks(lacking.checks)).toMatchObject([{ id: 'webhook:WEB_HOOK', status: 'fail' }])
    })

    it('names the project whose value is no address, never the value', async () => {
        const typed = 'https://hooks.example.com/services/SECRETPART'
        await keep('ROOM_HOOK', typed)

        const result = await run([channel(web, 'web', 'releases')])

        // A warning: the connection is every project's that may use it, and it works.
        expect(result.status).toBe('degraded')
        expect(webhooks(result.checks)).toMatchObject([
            {
                status: 'warn',
                message:
                    'The value the project web keeps of ROOM_HOOK is not a webhook URL of Google Chat. Set it again on that project’s Secrets page. Used by web/releases.',
                words: {
                    message: [{ id: 'connection_check.own_address.wrong', params: { project: 'web' } }],
                    hint: [{ id: 'connection_check.used_by', params: { channels: ['web/releases'] } }]
                }
            }
        ])
        expect(JSON.stringify([result, logged])).not.toContain('SECRETPART')
    })

    it('warns where the value cannot be opened, saying whose it is', async () => {
        await keep('ROOM_HOOK', 'x', { ciphertext: 'v1.nonce.broken' })

        const { checks } = await run([channel(web, 'web', 'releases')])

        expect(webhooks(checks)).toMatchObject([
            {
                id: 'webhook:web:ROOM_HOOK',
                status: 'warn',
                message: expect.stringMatching(
                    /^The value the project web keeps could not be read: Grant could not open the project's secret ROOM_HOOK.*Used by web\/releases\.$/
                )
            }
        ])
    })

    it('leaves a name the connector declares to the connection, whatever a project keeps', async () => {
        await keep('SERVICE_ACCOUNT_KEY', chat.webhookUrl('spaces/TRAP'))

        const { checks } = await run([channel(web, 'web', 'releases', 'SERVICE_ACCOUNT_KEY')])

        expect(webhooks(checks)).toMatchObject([{ id: 'webhook:SERVICE_ACCOUNT_KEY', status: 'fail' }])
    })

    it('judges no app channel by a project’s value, whatever its space is written as', async () => {
        await keep('ROOM_HOOK', chat.webhookUrl('spaces/OWN'))

        const { checks } = await run([{ ...channel(web, 'web', 'releases'), mode: 'app' }])

        expect(checks.filter(({ id }) => id.startsWith('webhook:'))).toEqual([])
        // A secret's name is no space: the check fails it without quoting it.
        expect(checks).toContainEqual(expect.objectContaining({ id: 'space:(unfit)', status: 'fail' }))
    })

    it('counts the channels past ten', async () => {
        await keep('ROOM_HOOK', chat.webhookUrl('spaces/OWN'))

        const { checks } = await run(
            Array.from({ length: 12 }, (_, index) => channel(web, 'web', `c-${index}`))
        )

        expect(webhooks(checks)[0]?.message).toMatch(/Used by web\/c-0, .*web\/c-9 and 2 more\.$/)
    })
})

describe('the time a test of a connection has for what projects keep', () => {
    const channel = (channelId: string, target: string) => ({
        projectId: web,
        projectSlug: 'web',
        channelId,
        mode: 'webhook',
        target
    })

    /** The runtime over a database that answers for a project's value of `slow` only when told to. */
    const stalling = (slow: string) => {
        const asked: string[] = []
        let answer = () => {}
        const held = new Promise<void>((resolve) => {
            answer = resolve
        })
        const over: ConnectorRuntimeOptions = {
            ...runtime,
            store: {
                readConnectionSecret: (...args) => store.readConnectionSecret(...args),
                readProjectSecret: (scope, place) => {
                    asked.push(place.name)

                    return place.name === slow
                        ? held.then(() => store.readProjectSecret(scope, place))
                        : store.readProjectSecret(scope, place)
                }
            }
        }

        return { over, asked, answer }
    }
    const test = async (
        over: ConnectorRuntimeOptions,
        channels: ConnectionChannel[],
        stop?: AbortSignal,
        module: ConnectorModule = googleChat
    ) =>
        testConnection(over, module, await connection(), stop, {
            connectionChannels: async () => channels
        })

    afterEach(() => vi.useRealTimers())

    it('counts those not read in time, and judges them by nothing', async () => {
        await keep('FIRST_HOOK', chat.webhookUrl('spaces/OWN'))
        const { over, asked, answer } = stalling('SLOW_HOOK')
        const row = await connection()
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

        const testing = testConnection(over, googleChat, row, undefined, {
            connectionChannels: async () => [
                channel('a', 'FIRST_HOOK'),
                channel('b', 'SLOW_HOOK'),
                channel('c', 'LATER_HOOK')
            ]
        })
        await vi.advanceTimersByTimeAsync(OWN_READS_MS)
        const result = await testing
        const checks = result?.checks ?? []

        // Neither as missing nor as wrong: each may have a value of its project's own.
        expect(checks.map(({ id }) => id).filter((id) => id.startsWith('webhook:'))).toEqual([
            'webhook:web:FIRST_HOOK'
        ])
        expect(checks.find(({ id }) => id === 'own_addresses')).toMatchObject({
            status: 'ok',
            message:
                'Channels not checked, as the webhook URLs their projects keep were not read in time: 2. Test again.',
            words: { id: 'connection_check.own_address.late', params: { channels: 2 } }
        })
        expect(checks.filter(({ status }) => status === 'fail')).toEqual([])
        // The read left behind answers at last, and nothing more is asked.
        answer()
        vi.useRealTimers()
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(asked).toEqual(['FIRST_HOOK', 'SLOW_HOOK'])
        expect(OWN_READS_MS).toBeLessThan(TEST_TIMEOUT_MS)
    })

    it('stops at the caller’s signal, and asks for no other value', async () => {
        const { over, asked } = stalling('SLOW_HOOK')
        const caller = new AbortController()
        const asks = vi.fn(async () => [])
        const testing = test(over, [channel('a', 'SLOW_HOOK'), channel('b', 'LATER_HOOK')], caller.signal, {
            ...googleChat,
            test: asks
        })
        const failed = failureOf(testing)

        await vi.waitFor(() => expect(asked).toEqual(['SLOW_HOOK']))
        const reason = new Error('the job is out of time')
        caller.abort(reason)

        expect(await failed).toBe(reason)
        expect(asked).toEqual(['SLOW_HOOK'])
        expect(asks).not.toHaveBeenCalled()
    })

    it('reads nothing for a caller that has stopped already', async () => {
        const { over, asked } = stalling('SLOW_HOOK')
        const reason = new Error('shutting down')

        await expect(test(over, [channel('a', 'SLOW_HOOK')], AbortSignal.abort(reason))).rejects.toBe(reason)
        expect(asked).toEqual([])
    })

    it('says how many channels were read, with those it judged itself', async () => {
        await keep('ROOM_HOOK', chat.webhookUrl('spaces/OWN'))

        const result = await test(
            runtime,
            Array.from({ length: 501 }, (_, index) => channel(`c-${index}`, 'ROOM_HOOK'))
        )

        expect(result?.checks.find(({ id }) => id === 'channels')?.message).toBe(
            'Channels after the first 500 were not read, so where they send is not checked.'
        )
    })
})
