// SPDX-License-Identifier: Apache-2.0
// POST /api/v1/projects/{project}/channels/{channel}/test on SQLite, with the real Google Chat connector
// against its fake: who may send one, where it goes, what is answered and what is kept.

import type { SafeFetch } from '@grantgate/connector-sdk'
import { createTestContext, fakeGoogleChat } from '@grantgate/connector-sdk/testing'
import { untold } from '@grantgate/words/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { channelPace } from './card-delivery.ts'
import { cardNotifiers } from './card-notifier.ts'
import type { channelTested } from './channel-test.docs.ts'
import type { ChannelTestOptions } from './channel-test.ts'
import type { ChannelTestEvent } from './channel-test-event.ts'
import { memoryKv } from './connector-runtime.ts'
import { MODULES } from './connectors.ts'
import { projectSecretVault } from './project-secret-vault.ts'
import {
    appFor,
    BASE,
    clock,
    exec,
    grant,
    ids,
    orgId,
    person,
    projectId,
    publish,
    requester,
    requestTime,
    rev,
    rows,
    setUp,
    store,
    tearDown
} from './run-decision.fixtures.ts'
import { createSecretVault } from './secret-vault.ts'

const vault = createSecretVault([Buffer.alloc(32, 9).toString('base64')])

let chat: Awaited<ReturnType<typeof fakeGoogleChat>>
let connectionId: string
let pace: ReturnType<typeof channelPace>
let events: ChannelTestEvent[]
let logged: string[]
/** What the connector calls chat with; a test may put its own in front. */
let reach: SafeFetch

const room = (id: string, more: object = {}) => ({
    id,
    kind: 'google_chat',
    connection: connectionId,
    mode: 'webhook',
    target: 'ROOM_HOOK',
    ...more
})
const app = (id: string) => room(id, { mode: 'app', target: 'spaces/APP' })
const channels = () => [room('releases', { name: 'Release room' }), app('builds')]

async function connect(name: string, kind: string, secrets: Record<string, string> = {}) {
    const id = ids.next()

    await store.createConnection({
        id,
        orgId,
        kind,
        name,
        config: {},
        connectorVersion: '0.0.0',
        createdBy: ids.next(),
        now: requestTime,
        secrets: Object.entries(secrets).map(([secret, value]) => {
            const secretId = ids.next()
            const sealed = vault.seal({ orgId, secretId, version: 1 }, value)

            return { id: secretId, name: secret, version: 1, ...sealed }
        })
    })

    return id
}

beforeEach(async () => {
    await setUp()
    chat = await fakeGoogleChat({
        hookUrl: 'https://grant.test/hooks/c',
        spaces: ['spaces/APP', 'spaces/SHARED', 'spaces/OWN'],
        now: clock.now
    })
    connectionId = await connect('Chat', 'google_chat', {
        SERVICE_ACCOUNT_KEY: chat.serviceAccount.json,
        ROOM_HOOK: chat.webhookUrl('spaces/SHARED'),
        NOT_A_HOOK: 'hunter2-not-an-address'
    })
    await publish({ channels: channels() })
    pace = channelPace()
    events = []
    logged = []
    const real = createTestContext({ fakes: chat.servers }).http
    reach = (url, init) => real(url, init)
})

afterEach(async () => {
    vi.useRealTimers()
    await tearDown()
})

function build(options: Partial<ChannelTestOptions> = {}) {
    const log = (message: string, fields?: unknown) => logged.push(JSON.stringify([message, fields]))
    const notifierFor = cardNotifiers(
        {
            store,
            vault,
            http: (url, init) => reach(url, init),
            baseUrl: BASE,
            clock,
            log: { debug: log, info: log, warn: log, error: log },
            kv: memoryKv(clock)
        },
        MODULES
    )

    return appFor({
        channelTest: {
            store,
            roles: store,
            clock,
            ids,
            notifierFor,
            pace,
            log: { warn: (fields, message) => logged.push(JSON.stringify([message, fields])) },
            onEvent: (event) => events.push(event),
            ...options
        }
    })
}

interface Answered extends Partial<Omit<ReturnType<typeof channelTested.parse>, 'words'>> {
    code?: string
    detail?: string
    words?: never
}

async function test(
    channel = 'releases',
    {
        by = requester as string | null,
        on = build(),
        project = 'web',
        headers = {} as Record<string, string>
    } = {}
) {
    const response = await on.request(`${BASE}/api/v1/projects/${project}/channels/${channel}/test`, {
        method: 'POST',
        headers: { origin: BASE, ...(by && { cookie: `__Host-grant_session=${by}` }), ...headers }
    })
    const body = (await response.json()) as Answered

    return { http: response.status, headers: response.headers, body }
}

const spaces = () => chat.messages.map((message) => message.space)
const published = async () => (await store.getPublished(projectId))?.document as Record<string, unknown>

/** An open draft: what is published, changed. */
async function draft(patch: object) {
    const document = { ...(await published()), ...patch }

    await store.openDraft({
        id: ids.next(),
        orgId,
        projectId,
        baseRevisionId: rev,
        document,
        schemaVersion: 1,
        authorId: requester,
        now: requestTime
    })
}

const protect = { environments: [{ id: 'staging', name: 'Staging', protected: true }] }
const secretsOfHook = () => {
    const url = new URL(chat.webhookUrl('spaces/SHARED'))

    return [url.searchParams.get('key') as string, url.searchParams.get('token') as string]
}

describe('sending a test card', () => {
    it('posts one card to the channel and keeps nothing of it but the audit event', async () => {
        const before = rows('SELECT id FROM job').length
        const { http, headers, body } = await test()

        expect([http, headers.get('cache-control'), body]).toEqual([
            200,
            'no-store',
            {
                outcome: 'sent',
                message: 'The card was sent. Look for it in the chat.',
                words: { id: 'channel_test.sent' }
            }
        ])
        expect(spaces()).toEqual(['spaces/SHARED'])
        const card = JSON.stringify(chat.messages[0]?.body)
        for (const shown of [
            'Test card',
            'Web',
            'Release room',
            'Sent by',
            'Nothing was released or run',
            `${BASE}/projects/web/configure/channels?org=${orgId}`
        ]) {
            expect(card).toContain(shown)
        }
        expect(card).not.toContain('action')
        expect(events).toEqual([
            {
                type: 'channel.tested',
                orgId,
                projectId,
                channelId: 'releases',
                outcome: 'sent',
                connection: connectionId,
                mode: 'webhook',
                target: 'ROOM_HOOK',
                actor: `user:${requester}`,
                ip: null,
                userAgent: null
            }
        ])
        expect(rows('SELECT id FROM job')).toHaveLength(before)
        expect(rows('SELECT * FROM card_message')).toEqual([])
    })

    it('words it for each channel’s locale and zone, or else in the project’s zone', async () => {
        const project = { ...((await published()).project as object), timezone: 'Asia/Tokyo' }
        const thai = room('releases', { locale: 'th', timezone: 'Asia/Bangkok' })
        await draft({ project, channels: [thai, app('builds')] })
        const on = build()

        await test('releases', { on })
        await test('builds', { on })

        const [first, second] = chat.messages.map((message) => JSON.stringify(message.body))
        expect(spaces()).toEqual(['spaces/SHARED', 'spaces/APP'])
        expect(first).toContain('การ์ดทดสอบ')
        expect(first).toContain('(Asia/Bangkok)')
        expect(second).toContain('(Asia/Tokyo)')
    })

    it('tests the channel as the open draft has it', async () => {
        await draft({ channels: [app('releases')] })

        expect((await test()).body.outcome).toBe('sent')
        expect(spaces()).toEqual(['spaces/APP'])
    })

    it('posts to the address the project keeps under the channel’s name', async () => {
        const id = ids.next()
        const place = { orgId, projectId, connectionId, name: 'ROOM_HOOK', secretId: id, version: 1 }
        const value = chat.webhookUrl('spaces/OWN')
        await store.writeProjectSecret(
            { orgId },
            {
                projectId,
                connectionId,
                connectionRowVersion: 1,
                secret: {
                    id,
                    name: 'ROOM_HOOK',
                    version: 1,
                    ...projectSecretVault(vault).sealFor(place, value)
                },
                by: requester,
                now: requestTime
            }
        )

        expect((await test()).body.outcome).toBe('sent')
        expect(spaces()).toEqual(['spaces/OWN'])
    })

    it('says a card was sent when the chat took it without saying where it is', async () => {
        chat.failNext('create', { status: 200, body: {} })

        const { body } = await test()

        expect([body.outcome, events[0]?.outcome]).toEqual(['sent', 'sent'])
    })

    it('still says it was sent when the audit event cannot be told', async () => {
        const on = build({
            onEvent: () => {
                throw new Error('down')
            }
        })

        expect((await test('releases', { on })).body.outcome).toBe('sent')
        expect(spaces()).toEqual(['spaces/SHARED'])
    })
})

describe('the time limit', () => {
    it('stops a send and answers, though the connector heeds nothing', async () => {
        let told: AbortSignal | null | undefined
        let reached = () => {}
        const sending = new Promise<void>((resolve) => {
            reached = resolve
        })
        reach = (_, init) => {
            told = init?.signal
            reached()
            return new Promise(() => {})
        }
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        const answered = test()
        await sending
        await vi.advanceTimersByTimeAsync(14_999)
        expect(told?.aborted).toBe(false)
        await vi.advanceTimersByTimeAsync(1)
        expect(told?.aborted).toBe(true)
        await vi.advanceTimersByTimeAsync(1000)

        expect((await answered).body.outcome).toBe('unknown')
        expect(events.map((event) => event.outcome)).toEqual(['unknown'])
    })
})

describe('a connection that is never read', () => {
    it('is answered at the time limit as not sent, and the channel is let go', async () => {
        let reached = () => {}
        const reading = new Promise<void>((resolve) => {
            reached = resolve
        })
        const getConnection = () => {
            reached()
            return new Promise<never>(() => {})
        }
        const on = build({ store: { ...store, getConnection } })
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        const answered = test('releases', { on })
        await reading
        await vi.advanceTimersByTimeAsync(15_000)

        const { body } = await answered
        expect([body.outcome, body.words]).toEqual(['failed', { id: 'channel_test.not_started' }])
        expect([spaces(), events.map((event) => event.outcome)]).toEqual([[], ['failed']])
        const again = test('releases', { on })
        await vi.advanceTimersByTimeAsync(15_000)
        expect((await again).body.outcome).toBe('failed')
    })
})

describe('a card that was not sent', () => {
    it('says why, and nothing of the address', async () => {
        const url = chat.webhookUrl('spaces/SHARED')
        chat.failNext('create', { status: 403, body: { error: { code: 403, message: `No: ${url}` } } })

        const { http, body } = await test()

        expect([http, body.outcome, events[0]?.outcome]).toEqual([200, 'failed', 'failed'])
        expect(body.message).toBeTruthy()
        expect(logged.join()).toContain('a test card: failed')
        // Said by the secret's name: neither the space cut out of the address, nor where it was to go.
        expect(body.message).toContain('ROOM_HOOK')
        expect(JSON.stringify([body, events, logged])).not.toContain('spaces/')
        expect(events[0]).not.toHaveProperty('target')
        for (const secret of secretsOfHook()) {
            expect(JSON.stringify([body, events, logged])).not.toContain(secret)
        }
    })

    it('says a secret is no webhook address without showing what it holds', async () => {
        await draft({ channels: [room('releases', { target: 'NOT_A_HOOK' })] })

        const { body } = await test()

        expect([body.outcome, body.message]).toEqual([
            'failed',
            'The secret NOT_A_HOOK is not a Google Chat incoming webhook URL.'
        ])
        expect(JSON.stringify([body, events, logged])).not.toContain('hunter2')
    })
})

describe('the pace of a chat', () => {
    const releases = () => ({ ...room('releases'), locale: 'en' as const })

    it('holds the channel for card jobs after a test was told to slow down', async () => {
        chat.failNext('create', { status: 429, headers: { 'retry-after': '30' } })

        const { body } = await test()

        expect(body).toMatchObject({ outcome: 'failed', retryAfterSeconds: 30 })
        expect(pace.left(projectId, releases() as never, clock.now().getTime())).toBe(30_000)
        const again = await test()
        expect([again.http, again.headers.get('retry-after'), again.body.code]).toEqual([
            429,
            '30',
            'rate_limited'
        ])
        expect(spaces()).toEqual([])
    })

    it('sends nothing to a channel that a card job holds, and says for how long', async () => {
        pace.limited(projectId, releases() as never, clock.now().getTime(), 45_000)

        const { http, headers, body } = await test()

        expect([http, headers.get('retry-after'), body.words]).toEqual([
            429,
            '45',
            { id: 'channel_test.held', params: { seconds: 45 } }
        ])
        expect([spaces(), events]).toEqual([[], []])
    })
})

describe('who may send one, and how often', () => {
    it.each(['builder', 'project_admin'] as const)('is a %s of the project', async (role) => {
        const user = person('member')
        await grant(user, [role])

        expect((await test('releases', { by: user })).body.outcome).toBe('sent')
    })

    it.each(['viewer', 'deployer'] as const)('is not a %s', async (role) => {
        const user = person('member')
        await grant(user, [role])

        const { http, body } = await test('releases', { by: user })

        expect([http, body.code, untold(body)]).toEqual([403, 'auth.forbidden', []])
        expect([spaces(), events]).toEqual([[], []])
    })

    it('is not an API token', async () => {
        const headers = { authorization: 'Bearer grant_0123456789' }

        expect((await test('releases', { by: null, headers })).http).toBe(401)
        expect(spaces()).toEqual([])
    })

    it('is not a page of another site', async () => {
        const headers = { origin: 'https://evil.example' }

        expect((await test('releases', { headers })).http).toBe(403)
        expect(spaces()).toEqual([])
    })

    it('is 5 a minute for a person, whatever became of them', async () => {
        const on = build()
        for (const channel of ['releases', 'builds', 'nowhere', 'nowhere', 'nowhere']) {
            await test(channel, { on })
        }

        const { http, headers, body } = await test('releases', { on })

        expect([http, headers.get('retry-after'), untold(body)]).toEqual([429, '60', []])
        expect(spaces()).toEqual(['spaces/SHARED', 'spaces/APP'])
    })

    it('is one at a time for a channel, and the next once it ended', async () => {
        const held: (() => void)[] = []
        const send = reach
        let reached = () => {}
        const sending = new Promise<void>((resolve) => {
            reached = resolve
        })
        reach = async (url, init) => {
            await new Promise<void>((resolve) => {
                held.push(resolve)
                reached()
            })
            return send(url, init)
        }
        const on = build()
        const first = test('releases', { on })
        await sending

        const second = await test('releases', { on })
        expect([second.http, second.body.code, untold(second.body)]).toEqual([
            409,
            'channel.test_running',
            []
        ])
        held[0]?.()
        expect((await first).body.outcome).toBe('sent')
        reach = send
        expect((await test('releases', { on })).body.outcome).toBe('sent')
        expect(spaces()).toEqual(['spaces/SHARED', 'spaces/SHARED'])
    })
})

describe('what refuses a test before anything is sent', () => {
    async function refused(channel: string, http: number, code: string, id: string) {
        const answered = await test(channel)

        expect([answered.http, answered.body.code, untold(answered.body)]).toEqual([http, code, []])
        expect(answered.body.words).toMatchObject({ id })
        expect([spaces(), events]).toEqual([[], []])
    }

    it('is an unknown channel', async () => {
        await refused('nowhere', 404, 'not_found', 'channel_test.no_channel')
    })

    it('is an archived project', async () => {
        exec('UPDATE project SET archived_at = ? WHERE id = ?', requestTime.getTime(), projectId)

        await refused('releases', 409, 'project.archived', 'project.archived.channel_test')
    })

    it.each([
        ['a channel with no connection', { kind: 'webhook', target: 'HOOK' }, 'no_connection'],
        [
            'a connection that is gone',
            { kind: 'google_chat', connection: '01890000-0000-7000-8000-000000000000', target: 'spaces/APP' },
            'connection_gone'
        ]
    ])('is %s', async (_, channel, why) => {
        await draft({ channels: [{ id: 'releases', ...channel }] })

        await refused('releases', 409, 'channel.unavailable', `channel_test.${why}`)
    })

    it.each(['app', 'webhook'])(
        'is a %s channel with an address as its target, which is quoted nowhere',
        async (mode) => {
            await draft({ channels: [room('releases', { mode, target: chat.webhookUrl('spaces/SHARED') })] })
            let requests = 0
            reach = () => {
                requests += 1
                throw new Error('nothing is asked of the chat')
            }

            const { http, body } = await test()

            expect([http, body.code, untold(body)]).toEqual([409, 'channel.unavailable', []])
            expect(body.words).toMatchObject({ id: 'channel_test.url' })
            expect([requests, events]).toEqual([0, []])
            const told = JSON.stringify(body) + logged.join()
            for (const secret of secretsOfHook()) expect(told).not.toContain(secret)
        }
    )

    it.each([
        ['app', 'HOOK_t31', 'space'],
        ['webhook', 'spaces/t31', 'secret']
    ])('is a target of the wrong shape for the %s mode', async (mode, target, why) => {
        await draft({ channels: [room('releases', { mode, target })] })

        const { http, body } = await test()

        expect([http, body.code, untold(body)]).toEqual([409, 'channel.unavailable', []])
        expect(body.words).toMatchObject({ id: `channel_test.${why}` })
        expect([spaces(), events]).toEqual([[], []])
        expect(JSON.stringify(body) + logged.join()).not.toContain('t31')
    })

    it('is a connection that is off', async () => {
        exec("UPDATE connection SET status = 'disabled' WHERE id = ?", connectionId)

        await refused('releases', 409, 'channel.unavailable', 'channel_test.connection_off')
    })

    it('is a connection the project may not use', async () => {
        exec('UPDATE connection SET project_ids = ? WHERE id = ?', JSON.stringify([ids.next()]), connectionId)

        await refused('releases', 409, 'channel.unavailable', 'channel_test.not_allowed')
    })

    it('is a connection that posts no cards', async () => {
        const other = await connect('Web hooks', 'http')
        await draft({ channels: [room('releases', { connection: other })] })

        await refused('releases', 409, 'channel.unavailable', 'channel_test.cannot_post')
    })

    it('is a connection of another chat', async () => {
        await draft({ channels: [room('releases', { kind: 'slack' })] })

        await refused('releases', 409, 'channel.unavailable', 'channel_test.other_platform')
    })
})

describe('a project with a protected environment', () => {
    beforeEach(() => publish({ environment: { protected: true }, channels: channels() }))

    it('tests a channel that posts where it is published to, saying of it only what is published', async () => {
        await draft({ channels: [room('releases', { name: 'PROD IS DOWN', locale: 'th' })] })

        expect((await test()).body.outcome).toBe('sent')
        const card = JSON.stringify(chat.messages[0]?.body)
        expect(card).toContain('Release room')
        expect(card).toContain('Test card')
        expect(card).not.toContain('PROD IS DOWN')
    })

    it('sends nothing while the published one cannot be read, whatever the draft says', async () => {
        await draft({ environments: [{ id: 'staging', name: 'Staging' }], channels: [app('releases')] })
        exec("UPDATE config_revision SET document = '{}' WHERE id = ?", rev)

        const { http, body } = await test()

        expect([http, body.code, untold(body)]).toEqual([409, 'config.unreadable', []])
        expect([spaces(), events]).toEqual([[], []])
    })

    it.each([
        ['another target', { target: 'NOT_A_HOOK' }],
        ['another mode', { mode: 'app', target: 'ROOM_HOOK' }],
        ['another kind', { kind: 'slack' }],
        ['another connection', { connection: '01890000-0000-7000-8000-000000000000' }],
        ['a new id', { id: 'fresh' }]
    ])('sends nothing to a channel with %s than published', async (_, change) => {
        const channel = room('releases', change)
        await draft({ channels: [channel] })

        const { http, body } = await test(channel.id)

        expect([http, body.code, untold(body)]).toEqual([409, 'channel.unpublished', []])
        expect(spaces()).toEqual([])
    })

    it('stays so while only the published configuration protects an environment', async () => {
        await draft({ environments: [{ id: 'staging', name: 'Staging' }], channels: [app('releases')] })

        expect((await test()).body.code).toBe('channel.unpublished')
    })

    it('counts a protection the draft alone adds', async () => {
        await publish({ channels: channels() })
        await draft({ ...protect, channels: [app('releases')] })

        expect((await test()).body.code).toBe('channel.unpublished')
    })
})
