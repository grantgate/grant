// SPDX-License-Identifier: Apache-2.0
// `POST /hooks/{connectionId}`: the real SQLite store and the Google Chat connector, against the fake Google
// Chat, whose tokens are signed with real keys.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strings } from '@grantgate/card-model'
import { ConnectorError, type SafeFetch } from '@grantgate/connector-sdk'
import {
    CHAT_SYSTEM_SIGNER,
    createTestClock,
    createTestContext,
    type FakeGoogleChat,
    fakeGoogleChat,
    linkIn
} from '@grantgate/connector-sdk/testing'
import { releaseCardKey, uuidv7Generator } from '@grantgate/core'
import { openSqlite, type Store } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from './app.ts'
import { fakeAuth, type Person } from './auth.fixtures.ts'
import { memoryKv } from './connector-runtime.ts'
import { MAX_HOOK_BODY } from './hook-body.ts'
import type { HookOptions } from './hooks.ts'
import { publishConfig, readyRelease, ship } from './link.fixtures.ts'
import { createLinkTokens } from './link-token.ts'
import { asIfSent } from './rate-limit.fixtures.ts'

vi.mock('./rate-limit.ts', async (original) =>
    (await import('./rate-limit.fixtures.ts')).watchedRateLimit(original)
)

const BASE = 'https://grant.test'
const clock = createTestClock(new Date('2026-12-10T10:00:00Z'))
const ids = uuidv7Generator(clock)
const tokens = createLinkTokens({ masterKeys: [Buffer.alloc(32, 7).toString('base64')], clock, ids })
const USER = { name: 'users/1001', displayName: 'Alice' }

let dir: string
let store: Store
let chat: FakeGoogleChat
let orgId: string
let projectId: string
let releaseId: string
let revisionId: string
let connectionId: string
let lines: Array<{ level: string; message: string; fields?: unknown }>
let people: Map<string, Person>

const fixture = () => ({ store, ids, now: clock.now(), orgId, projectId })
const logged = () => JSON.stringify(lines)
// biome-ignore lint/suspicious/noExplicitAny: the store exposes its database as unknown.
const sql = (text: string) => (store.authDatabase.db as any).$client.prepare(text)

async function connect(options: {
    kind?: string
    config?: Record<string, unknown>
    org?: string
    id?: string
}) {
    const id = options.id ?? ids.next()

    await store.createConnection({
        id,
        orgId: options.org ?? orgId,
        kind: options.kind ?? 'google_chat',
        name: `Chat ${id}`,
        config: options.config ?? { signer: chat.addonSigner },
        connectorVersion: '0.0.0',
        createdBy: ids.next(),
        now: clock.now(),
        secrets: []
    })

    return id
}

function build(overrides: Partial<HookOptions> = {}) {
    const fetching = createTestContext({ clock, fakes: chat.servers, baseUrl: BASE }).http
    const write = (level: string) => (fields: object, message: string) => {
        lines.push({ level, message, fields })
    }
    const say = (level: string) => (message: string, fields?: Record<string, unknown>) => {
        lines.push({ level, message, ...(fields && { fields }) })
    }

    return createApp({
        version: 'test',
        baseUrl: BASE,
        identity: {
            auth: fakeAuth(people),
            providers: [],
            passkey: false,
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
            clientIp: (c) => c.req.header('x-test-address') ?? '203.0.113.1',
            hooks: {
                store,
                runtime: {
                    store,
                    vault: { open: () => '' },
                    http: fetching,
                    baseUrl: BASE,
                    clock,
                    log: { debug: say('debug'), info: say('info'), warn: say('warn'), error: say('error') },
                    kv: memoryKv(clock)
                },
                tokens,
                baseUrl: BASE,
                runActions: true,
                clock,
                log: { info: write('info'), warn: write('warn'), error: write('error') },
                ...overrides
            }
        }
    })
}

let app: ReturnType<typeof build>

const button = (patch: Record<string, string> = {}) => ({
    v: '1',
    op: 'run',
    releaseId,
    releaseRevision: '1',
    actionId: 'ship',
    environmentId: 'production',
    rev: '1',
    ...patch
})
const addonToken = () =>
    chat.idToken({ email: chat.addonSigner, email_verified: true, aud: `${BASE}/hooks/${connectionId}` })
const pressed = (parameters: Record<string, string> = button()) =>
    chat.addonEvent('button', { user: USER, parameters })

interface Sent {
    hook?: string
    token?: string | null
    body?: unknown
    address?: string
    signal?: AbortSignal
}

/** What Chat would send, to the app. */
async function send({ hook = connectionId, token, body = pressed(), address, signal }: Sent = {}) {
    const bearer = token === undefined ? await addonToken() : token

    return app.request(`${BASE}/hooks/${hook}`, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            ...(bearer !== null && { authorization: `Bearer ${bearer}` }),
            ...(address && { 'x-test-address': address })
        },
        body: typeof body === 'string' ? body : JSON.stringify(body),
        ...(signal && { signal })
    })
}

interface Message {
    text: string
    privateMessageViewer?: { name: string }
}

const addonMessage = async (response: Response) =>
    (
        (await response.json()) as {
            hostAppDataAction: { chatDataAction: { createMessageAction: { message: Message } } }
        }
    ).hostAppDataAction.chatDataAction.createMessageAction.message

beforeEach(async () => {
    clock.set(new Date('2026-12-10T10:00:00Z'))
    dir = mkdtempSync(join(tmpdir(), 'grant-hooks-'))
    store = openSqlite(join(dir, 'grant.db'))
    lines = []
    people = new Map()
    orgId = ids.next()
    projectId = ids.next()
    connectionId = ids.next()
    chat = await fakeGoogleChat({ hookUrl: `${BASE}/hooks/${connectionId}`, now: clock.now })
    await store.createProject({ id: projectId, orgId, slug: 'web', name: 'Web', now: clock.now() })
    revisionId = await publishConfig(fixture(), null)
    releaseId = await readyRelease(fixture(), revisionId)
    await connect({ id: connectionId })
    app = build()
})

afterEach(async () => {
    await store.close()
    rmSync(dir, { recursive: true, force: true })
})

describe('a button press', () => {
    it('is answered privately with a link to confirm exactly what was pressed, and starts nothing (PV-13)', async () => {
        const response = await send()

        expect(response.status).toBe(200)
        expect(response.headers.get('cache-control')).toBe('no-store')

        const message = await addonMessage(response)
        const url = linkIn(message)?.url as string

        expect(message.privateMessageViewer).toEqual({ name: 'users/1001' })
        expect(message.text).toContain('“Ship” for v1.2.0 on Production')
        expect(url.startsWith(`${BASE}/l/`)).toBe(true)
        expect(tokens.verify(url.slice(`${BASE}/l/`.length))).toMatchObject({
            ok: true,
            link: {
                orgId,
                projectId,
                releaseId,
                releaseRevision: 1,
                actionId: 'ship',
                environmentId: 'production'
            }
        })
        expect(sql('SELECT (SELECT count(*) FROM run) + (SELECT count(*) FROM job) AS n').get().n).toBe(0)
        expect(logged()).not.toContain(url.slice(`${BASE}/l/`.length))
    })

    it('says that nothing can be run in an archived project, with no link to confirm', async () => {
        await store.setProjectArchived(orgId, projectId, true, clock.now())

        const message = await addonMessage(await send())

        expect(message.text).toContain('This project is archived, so nothing can be run in it.')
        expect(linkIn(message)?.url ?? '').not.toContain('/l/')
    })

    it('is answered privately by a plain Chat app too', async () => {
        const id = await connect({ config: { signer: CHAT_SYSTEM_SIGNER, audiences: ['123456789012'] } })
        const response = await send({
            hook: id,
            token: await chat.systemToken(),
            body: chat.chatAppEvent('CARD_CLICKED', { user: USER, parameters: button() })
        })
        const message = (await response.json()) as Message

        expect(Object.keys(message).sort()).toEqual(['cardsV2', 'privateMessageViewer', 'text'])
        expect(message.privateMessageViewer).toEqual({ name: 'users/1001' })
        expect(linkIn(message)?.url.startsWith(`${BASE}/l/`)).toBe(true)
    })

    it.each<[string, () => Promise<unknown>, Record<string, string>, string]>([
        ['a card without the release’s revision', async () => {}, { releaseRevision: '' }, 'has changed'],
        [
            'a release that changed',
            async () => sql('UPDATE release SET revision = 2').run(),
            {},
            'has changed'
        ],
        [
            'an action that is gone',
            async () => publishConfig(fixture(), revisionId, [{ ...ship, id: 'other' }]),
            {},
            'not available'
        ],
        [
            'a release the action no longer takes',
            async () => sql("UPDATE release SET status = 'failed'").run(),
            {},
            'not available'
        ]
    ])('says %s makes the card out of date, with no link to confirm', async (_, change, patch, why) => {
        await change()
        const parameters: Record<string, string> = button(patch)

        if (parameters.releaseRevision === '') delete parameters.releaseRevision

        const message = await addonMessage(await send({ body: pressed(parameters) }))

        expect(message.privateMessageViewer).toEqual({ name: 'users/1001' })
        expect(message.text).toContain('out of date')
        expect(message.text).toContain(why)
        expect(linkIn(message)?.url).toBe(`${BASE}/projects/web/releases/${releaseId}?org=${orgId}`)
    })

    const limit = (projectIds: string[]) =>
        store.updateConnection(
            { orgId },
            { id: connectionId, expectedRowVersion: 1, projectIds, by: ids.next(), now: clock.now() }
        )

    it.each<[string, () => Promise<unknown>, Record<string, string>]>([
        ['as it was posted', async () => {}, {}],
        ['for a release that changed', async () => sql('UPDATE release SET revision = 2').run(), {}],
        ['for an action that is gone', async () => {}, { actionId: 'other' }],
        [
            'in an archived project',
            async () => store.setProjectArchived(orgId, projectId, true, clock.now()),
            {}
        ]
    ])(
        'tells a project that may no longer use the connection nothing of a card %s',
        async (_, change, patch) => {
            await change()
            expect(await limit([ids.next()])).toMatchObject({ status: 'updated' })

            const message = await addonMessage(await send({ body: pressed(button(patch)) }))

            expect(message.privateMessageViewer).toEqual({ name: 'users/1001' })
            expect(message.text).toBe('This card is no longer connected here. Open Grant instead.')
            expect(linkIn(message)).toBeUndefined()
        }
    )

    it('is answered as before for a project the connection lists', async () => {
        await limit([projectId])

        expect(linkIn(await addonMessage(await send()))?.url).toContain('/l/')
    })

    /** A card of the release as posted to `target`, last sent from the release's `revision`. */
    async function cardPosted(target: string, revision: number, message: string) {
        const scope = { orgId }
        const card = await store.leaseCardMessage(scope, {
            id: ids.next(),
            projectId,
            channelId: 'releases',
            cardKey: releaseCardKey(releaseId),
            connectionId,
            updateMode: 'in_place',
            releaseId,
            holder: 'card job',
            now: clock.now(),
            until: new Date(clock.now().getTime() + 60_000)
        })
        await store.recordCardMessage(scope, {
            id: card?.id as string,
            holder: 'card job',
            connectionId,
            updateMode: 'in_place',
            target,
            channelMode: 'app',
            platformRef: { name: `${target}/messages/${message}` },
            threadKey: null,
            lastEvent: 'release.ready',
            releaseVersion: 1,
            releaseRevision: revision,
            configRevisionId: revisionId,
            now: clock.now()
        })
    }
    const ELSEWHERE = 'Another card in this space shows where this release stands now.'

    // The button that is pressed is on the message `spaces/AAAA/messages/m1`.
    it.each([
        ['points to another card of this space', 'spaces/AAAA', 2, '1', true],
        ['says nothing of a card in another space', 'spaces/BBBB', 2, '1', false],
        ['says nothing of a card that is still about the earlier build', 'spaces/AAAA', 1, '1', false],
        ['does not point to the card that was pressed', 'spaces/AAAA', 2, 'm1', false]
    ])('of an out-of-date card %s', async (_, target, revision, message, named) => {
        sql('UPDATE release SET revision = 2').run()
        await cardPosted(target, revision, message)

        const { text } = await addonMessage(await send())

        expect(text).toContain('has changed')
        expect(text.includes(ELSEWHERE)).toBe(named)
    })

    it('still answers for an out-of-date card where the cards cannot be read', async () => {
        sql('UPDATE release SET revision = 2').run()
        await cardPosted('spaces/AAAA', 2, '1')
        app = build({
            store: {
                ...store,
                listCardMessages: async () => {
                    throw new Error('the database is busy')
                }
            }
        })

        const message = await addonMessage(await send())

        expect(message.text).toContain('has changed')
        expect(linkIn(message)?.url).toBe(`${BASE}/projects/web/releases/${releaseId}?org=${orgId}`)
        expect(message.text).not.toContain(ELSEWHERE)
        expect(lines).toContainEqual(expect.objectContaining({ level: 'warn' }))
    })

    it('is refused on a connection of another organization than the release’s, and logged bare', async () => {
        const other = await connect({ org: ids.next() })
        const token = await chat.idToken({
            email: chat.addonSigner,
            email_verified: true,
            aud: `${BASE}/hooks/${other}`
        })
        const message = await addonMessage(await send({ hook: other, token }))

        expect(message.privateMessageViewer).toEqual({ name: 'users/1001' })
        expect(linkIn(message)).toBeUndefined()
        expect(message.text).not.toContain('v1.2.0')
        expect(lines).toContainEqual({
            level: 'warn',
            message: expect.any(String),
            fields: { connectionId: other, reason: 'release_not_in_organization' }
        })
        expect(logged()).not.toContain(releaseId)
    })

    it('says that nothing is approved, rejected or cancelled from chat', async () => {
        for (const op of ['approve', 'reject', 'cancel']) {
            const message = await addonMessage(
                await send({ body: pressed({ v: '1', op, runId: ids.next(), rev: '1' }) })
            )

            expect(message.privateMessageViewer).toEqual({ name: 'users/1001' })
            expect(message.text).toContain('Nothing is approved, rejected or cancelled from chat.')
            expect(linkIn(message)).toBeUndefined()
        }
    })

    it('says that runs are not turned on, with no link and before anything is read of the release', async () => {
        const read = vi.fn()

        app = build({
            runActions: undefined,
            store: { ...store, getReleaseSummary: read, findProject: read, getRevision: read }
        })
        const message = await addonMessage(await send())

        expect(message.privateMessageViewer).toEqual({ name: 'users/1001' })
        expect(message.text).toContain('Runs are not turned on here')
        expect(linkIn(message)).toBeUndefined()
        expect(read).not.toHaveBeenCalled()
    })

    it('tells the person to try again when Grant cannot read what was pressed', async () => {
        app = build({
            store: {
                ...store,
                getReleaseSummary: async () => {
                    throw new Error(`the database is away, ${releaseId}`)
                }
            }
        })
        const message = await addonMessage(await send())

        expect(message.text).toContain('Press the button again')
        expect(lines).toContainEqual(expect.objectContaining({ level: 'error' }))
        expect(logged()).not.toContain(releaseId)
    })
})

describe('the language of the channel a card is in', () => {
    /** The published configuration with one channel to this space, in this language. */
    const channelled = (locale: 'en' | 'th', actions: object[] = [ship]) =>
        publishConfig(fixture(), revisionId, actions, {
            project: { slug: 'web', name: 'Web', defaultChannel: 'team' },
            channels: [
                { id: 'team', kind: 'google_chat', connection: connectionId, target: 'spaces/AAAA', locale }
            ]
        })
    const told = async (parameters?: Record<string, string>) => {
        const message = await addonMessage(await send({ body: pressed(parameters) }))

        return { text: message.text, button: linkIn(message)?.label }
    }

    it.each([
        ['th', 'โปรเจกต์นี้ถูก Archive จึงรันสิ่งใดในนี้ไม่ได้', 'เปิด Release'],
        ['en', 'This project is archived, so nothing can be run in it.', 'Open the release']
    ] as const)('says a refused press in %s, its button too', async (locale, text, button) => {
        await channelled(locale)
        await store.setProjectArchived(orgId, projectId, true, clock.now())

        expect(await told()).toEqual({ text, button })
    })

    it('asks to confirm in the channel’s language, with the names as they were written', async () => {
        await channelled('th')

        const { text, button } = await told()

        expect(text).toBe(
            'จะรัน “Ship” ให้ v1.2.0 บน Production ต้องยืนยันใน Grant เข้าสู่ระบบด้วยบัญชีในองค์กรนี้ที่มีสิทธิ์รัน ลิงก์ใช้ได้ 24 ชั่วโมง'
        )
        expect(button).toBe('ยืนยันใน Grant')
    })

    it('answers in that language before any release is known, the same whoever’s the release is', async () => {
        await channelled('th')
        const theirs = { org: ids.next(), project: ids.next() }
        await store.createProject({
            id: theirs.project,
            orgId: theirs.org,
            slug: 'theirs',
            name: 'Theirs',
            now: clock.now()
        })
        const other = { ...fixture(), orgId: theirs.org, projectId: theirs.project }
        const released = await readyRelease(other, await publishConfig(other, null))

        const unknown = await told(button({ releaseId: ids.next() }))

        expect(unknown.text).toBe('ปุ่มนี้ไม่ตรงกับ Release ไหนที่นี่ ใช้ปุ่มบนการ์ดที่ใหม่กว่า')
        expect(await told(button({ releaseId: released }))).toEqual(unknown)
        expect((await told(button({ op: 'approve' }))).text).toContain('จากแชตไม่ได้')

        app = build({ runActions: false })
        expect((await told()).text).toBe('ที่นี่ยังไม่ได้เปิดใช้ Run จึงยังไม่ได้เริ่มอะไร ถามผู้ดูแลระบบ Grant')
    })

    const NOT_HERE = 'This button does not match a release here. Use the buttons on a newer card.'
    const COULD_NOT = 'ตอนนี้ Grant ตรวจสอบไม่ได้ กดปุ่มอีกครั้งในอีกสักครู่'
    const elsewhere = async () => {
        throw new Error('The database is away.')
    }

    it.each<[string, HookOptions['store']['listProjectsByChannel']]>([
        ['fails', elsewhere],
        ['does not answer', () => new Promise(() => {})]
    ])('answers in English where the store %s, whatever was pressed', async (_, listProjectsByChannel) => {
        await channelled('th')
        const broken = { ...store, listProjectsByChannel, getReleaseSummary: elsewhere }
        const dead = (more: Partial<HookOptions> = {}) =>
            build({ store: broken, localeTimeoutMs: 20, ...more })

        app = dead()
        expect((await told(button({ op: 'approve' }))).text).toContain('from chat')
        // The press that could not be looked up.
        expect((await told()).text).toBe(
            'Grant could not check this just now. Press the button again in a moment.'
        )
        app = dead({ runActions: false })
        expect((await told()).text).toContain('Runs are not turned on here')
    })

    it('says in Thai that a press could not be checked, where only the channel can be read', async () => {
        await channelled('th')
        app = build({ store: { ...store, getReleaseSummary: elsewhere } })

        expect((await told()).text).toBe(COULD_NOT)
    })

    it('takes the space’s language for a release whose project has no channel there', async () => {
        await publishConfig(fixture(), revisionId, [ship])
        const other = ids.next()
        await store.createProject({ id: other, orgId, slug: 'api', name: 'Api', now: clock.now() })
        await publishConfig({ ...fixture(), projectId: other }, null, [ship], {
            project: { slug: 'api', name: 'Api', defaultChannel: 'team' },
            channels: [
                {
                    id: 'team',
                    kind: 'google_chat',
                    connection: connectionId,
                    target: 'spaces/AAAA',
                    locale: 'th'
                }
            ]
        })

        expect((await told()).button).toBe('ยืนยันใน Grant')
    })

    it('does not take the language of a project that may no longer use the connection', async () => {
        await channelled('th')
        await store.updateConnection(
            { orgId },
            {
                id: connectionId,
                expectedRowVersion: 1,
                projectIds: [ids.next()],
                by: ids.next(),
                now: clock.now()
            }
        )

        expect((await told()).text).toMatch(/^[A-Z]/)
        expect((await told(button({ releaseId: ids.next() }))).text).toBe(NOT_HERE)
    })

    it('does not note the language of a project that may no longer use the connection', async () => {
        await channelled('th')
        await store.updateConnection(
            { orgId },
            {
                id: connectionId,
                expectedRowVersion: 1,
                projectIds: [ids.next()],
                by: ids.next(),
                now: clock.now()
            }
        )
        let away = false
        const listProjectsByChannel: HookOptions['store']['listProjectsByChannel'] = (...asked) =>
            away ? elsewhere() : store.listProjectsByChannel(...asked)
        app = build({ store: { ...store, listProjectsByChannel } })
        // The second press is answered from what the first one read of the space, which nothing reads again.
        await told()
        await told()

        clock.advance(61_000)
        away = true

        // The last that is known of the space, which is what was read of it.
        expect((await told()).text).toMatch(/^[A-Z]/)
    })

    it('does not count a channel of the pressed card’s project that nothing routes to', async () => {
        const chat = { kind: 'google_chat', connection: connectionId, target: 'spaces/AAAA' }
        await publishConfig(fixture(), revisionId, [ship], {
            project: { slug: 'web', name: 'Web', defaultChannel: 'team' },
            channels: [
                { ...chat, id: 'team', locale: 'th' },
                { ...chat, id: 'old', locale: 'en' }
            ]
        })
        await store.setProjectArchived(orgId, projectId, true, clock.now())

        expect((await told()).text).toBe('โปรเจกต์นี้ถูก Archive จึงรันสิ่งใดในนี้ไม่ได้')
    })

    it('has the connector say in that language what it adds of its own', async () => {
        await channelled('th')
        // An address Chat cannot have a button to: the connector says that it left the link out.
        app = build({ baseUrl: 'http://grant.test' })

        expect((await told()).text).toContain('ไม่มีลิงก์ เพราะ GRANT_BASE_URL')
    })

    it('answers in English where no channel of the configuration is that space', async () => {
        await publishConfig(fixture(), revisionId, [ship], {
            channels: [
                {
                    id: 'team',
                    kind: 'google_chat',
                    connection: connectionId,
                    target: 'spaces/BBBB',
                    locale: 'th'
                }
            ]
        })

        expect((await told(button({ releaseId: ids.next() }))).text).toBe(
            'This button does not match a release here. Use the buttons on a newer card.'
        )
    })
})

describe('a press while the store does not answer', () => {
    const COULD_NOT = 'Grant could not check this just now. Press the button again in a moment.'
    const th = strings('th').chat.press

    beforeEach(async () => {
        await publishConfig(fixture(), revisionId, [ship], {
            project: { slug: 'web', name: 'Web', defaultChannel: 'team' },
            channels: [
                {
                    id: 'team',
                    kind: 'google_chat',
                    connection: connectionId,
                    target: 'spaces/AAAA',
                    locale: 'th'
                }
            ]
        })
    })
    afterEach(() => {
        vi.useRealTimers()
        vi.restoreAllMocks()
    })

    /** A read that ends only when the test says so, and when it was first asked for. */
    function held<Read extends (...args: never[]) => Promise<unknown>>(read: Read) {
        let asked = () => {}
        let end = () => {}
        const reached = new Promise<void>((resolve) => {
            asked = resolve
        })
        const ended = new Promise<void>((resolve) => {
            end = resolve
        })
        const held = (async (...args: Parameters<Read>) => {
            asked()
            await ended

            return read(...args)
        }) as Read

        return { read: held, reached, end }
    }

    /** What a press is answered once `ms` have passed since the held read was asked for. */
    async function toldAfter(ms: number, reached: Promise<void>, parameters?: Record<string, string>) {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

        const sent = send({ body: pressed(parameters) })
        await reached
        await vi.advanceTimersByTimeAsync(ms)

        return addonMessage(await sent)
    }

    it.each([
        // The language is still read, from the space.
        ['getReleaseSummary', 5000, th.failed],
        ['findProject', 5000, th.failed],
        ['getRevision', 5000, th.failed],
        // The language cannot be read either: a project that may be shut out gives none.
        ['getConnection', 6000, COULD_NOT]
    ] as const)('says that it could not check, where %s never ends', async (name, ms, text) => {
        const { read, reached } = held(store[name])
        app = build({ store: { ...store, [name]: read } })

        const message = await toldAfter(ms, reached)

        expect(message.text).toBe(text)
        expect(linkIn(message)).toBeUndefined()
        expect(lines).toContainEqual({
            level: 'error',
            message: 'could not answer a button press in time',
            fields: { connectionId }
        })
    })

    it.each(['listProjectsByChannel', 'getPublished'] as const)(
        'answers in English within a second, where %s never ends as the language is read',
        async (name) => {
            const { read, reached } = held(store[name])
            app = build({ store: { ...store, [name]: read } })

            const message = await toldAfter(1000, reached, button({ releaseId: ids.next() }))

            expect(message.text).toBe(
                'This button does not match a release here. Use the buttons on a newer card.'
            )
        }
    )

    it('leaves out only the sentence about a newer card, where the cards are never read', async () => {
        const { read, reached } = held(store.listCardMessages)
        app = build({ store: { ...store, listCardMessages: read } })

        const message = await toldAfter(1000, reached, button({ releaseRevision: '2' }))

        expect(message.text).toBe(th.outdated.release_changed)
        expect(linkIn(message)?.label).toBe(th.openRelease)
    })

    it.each([
        ['getReleaseSummary', 'getConnection'],
        ['getConnection', undefined]
    ] as const)('goes no further once it has answered, when %s ends late', async (name, next) => {
        const { read, reached, end } = held(store[name])
        const sign = vi.spyOn(tokens, 'sign')
        const after = vi.fn(store.getConnection)
        app = build({ store: { ...store, ...(next && { [next]: after }), [name]: read } })

        await toldAfter(6000, reached)
        vi.useRealTimers()
        // The read for the channel's language asks for the connection too: only what comes after counts.
        after.mockClear()
        end()
        await new Promise((resolve) => setTimeout(resolve, 0))

        expect(after).not.toHaveBeenCalled()
        expect(sign).not.toHaveBeenCalled()
    })

    it('stops with the request, without waiting for its own time', async () => {
        const request = new AbortController()
        const getReleaseSummary = () => {
            request.abort()

            return new Promise<never>(() => {})
        }
        app = build({ store: { ...store, getReleaseSummary } })

        const message = await addonMessage(await send({ signal: request.signal }))

        expect(message.text).toBe(COULD_NOT)
    })
})

describe('a request while the connection cannot be read', () => {
    const PRESS = 'ตอนนี้ Grant ตรวจสอบไม่ได้ กดปุ่มอีกครั้งในอีกสักครู่'
    const UNREAD = 'could not read the connection of a hook'

    /** How the read of the connection goes now. */
    let down: 'no' | 'hangs' | 'fails'
    let reached: Promise<void>
    let releases: ReturnType<typeof vi.fn<Store['getReleaseSummary']>>
    let members: ReturnType<typeof vi.fn<Store['memberByVerifiedEmail']>>

    beforeEach(async () => {
        await publishConfig(fixture(), revisionId, [ship], {
            project: { slug: 'web', name: 'Web', defaultChannel: 'team' },
            channels: [
                {
                    id: 'team',
                    kind: 'google_chat',
                    connection: connectionId,
                    target: 'spaces/AAAA',
                    locale: 'th'
                }
            ]
        })

        let asked = () => {}
        reached = new Promise<void>((resolve) => {
            asked = resolve
        })
        down = 'no'
        releases = vi.fn(store.getReleaseSummary)
        members = vi.fn(store.memberByVerifiedEmail)
        const getInboundConnection: Store['getInboundConnection'] = (id) => {
            if (down === 'no') return store.getInboundConnection(id)
            if (down === 'fails') return Promise.reject(new Error('The database is away.'))
            asked()

            return new Promise(() => {})
        }
        app = build({
            store: {
                ...store,
                getInboundConnection,
                getReleaseSummary: releases,
                memberByVerifiedEmail: members
            }
        })
    })
    afterEach(() => {
        vi.useRealTimers()
        vi.restoreAllMocks()
    })

    /** What is answered once the read of the connection has had its time. */
    async function sentWhileHung(sent?: Sent) {
        down = 'hangs'
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

        const answered = send(sent)
        await reached
        await vi.advanceTimersByTimeAsync(3000)

        return answered
    }

    it.each(['hangs', 'fails'] as const)(
        'tells who pressed that it could not be checked, where the read %s after an earlier one',
        async (how) => {
            expect(linkIn(await addonMessage(await send()))).toBeDefined()
            const sign = vi.spyOn(tokens, 'sign')
            releases.mockClear()

            down = how
            const response = how === 'hangs' ? await sentWhileHung() : await send()
            const message = await addonMessage(response)

            expect(message.text).toBe(PRESS)
            expect(message.privateMessageViewer).toEqual({ name: 'users/1001' })
            expect(linkIn(message)).toBeUndefined()
            expect(sign).not.toHaveBeenCalled()
            expect(releases).not.toHaveBeenCalled()
            expect(lines).toContainEqual({
                level: 'warn',
                message: UNREAD,
                fields: expect.objectContaining({
                    connectionId,
                    reason: how === 'hangs' ? 'late' : 'failed',
                    kept: true
                })
            })
        }
    )

    it.each(['hangs', 'fails'] as const)('answers a message the same way, where the read %s', async (how) => {
        await send()
        const body = chat.addonEvent('message', { user: USER })

        down = how
        const response = how === 'hangs' ? await sentWhileHung({ body }) : await send({ body })

        expect((await addonMessage(response)).text).toBe(
            'ตอนนี้ Grant ตรวจสอบไม่ได้ ถามอีกครั้งในอีกสักครู่ หรือเปิด Grant'
        )
        expect(members).not.toHaveBeenCalled()
    })

    it.each(['hangs', 'fails'] as const)(
        'asks for it again where nothing was read and the read %s',
        async (how) => {
            down = how
            const response = how === 'hangs' ? await sentWhileHung() : await send()

            expect(response.status).toBe(503)
            expect(response.headers.get('retry-after')).toBe('5')
            expect(await response.json()).toMatchObject({ code: 'hook.unavailable' })
        }
    )

    it('refuses a request that fails the check, with what was kept', async () => {
        await send()
        down = 'fails'

        const response = await send({ token: await chat.idToken({ email: 'x@acme.test' }) })

        expect(response.status).toBe(401)
        expect(await response.json()).toMatchObject({ code: 'hook.unverified' })
    })

    it('says nothing of the store for a sender that is gone, and does nothing more for it', async () => {
        await send()
        const gone = new AbortController()
        gone.abort()

        for (let n = 0; n < 65; n++) expect((await send({ signal: gone.signal })).status).toBe(503)
        expect(lines.filter(({ message }) => message === UNREAD)).toHaveLength(0)

        // The lines of a minute are all still there for a store that does fail.
        down = 'fails'
        await send()
        expect(lines.filter(({ message }) => message === UNREAD)).toHaveLength(1)
    })

    it('starts the time of a request once its connection is read, which has its own', async () => {
        const timeout = vi.spyOn(AbortSignal, 'timeout')
        let started: unknown[] = []
        const getInboundConnection: Store['getInboundConnection'] = (id) => {
            started = timeout.mock.calls.flat()

            return store.getInboundConnection(id)
        }
        app = build({ store: { ...store, getInboundConnection } })

        await send()

        expect(started).not.toContain(10_000)
        expect(timeout).toHaveBeenCalledWith(10_000)
    })

    it('does not answer for a connection that was read as disabled before the store went', async () => {
        await send()
        sql("UPDATE connection SET status = 'disabled' WHERE id = ?").run(connectionId)
        expect((await send()).status).toBe(404)

        expect((await sentWhileHung()).status).toBe(503)
    })

    it('writes so many lines of it a minute, whatever ids are sent', async () => {
        down = 'fails'

        for (let n = 0; n < 70; n++) expect((await send({ hook: ids.next(), token: null })).status).toBe(503)

        expect(lines.filter(({ message }) => message === UNREAD)).toHaveLength(60)
    })
})

describe('a whole database that stops answering', () => {
    afterEach(() => {
        vi.useRealTimers()
    })

    it('is said in the language the channel was last seen in, to a press and to a message', async () => {
        await publishConfig(fixture(), revisionId, [ship], {
            project: { slug: 'web', name: 'Web', defaultChannel: 'team' },
            channels: [
                {
                    id: 'team',
                    kind: 'google_chat',
                    connection: connectionId,
                    target: 'spaces/AAAA',
                    locale: 'th'
                }
            ]
        })
        let down = false
        let asked = () => {}
        const hanging = Object.fromEntries(
            Object.entries(store).map(([name, read]) => [
                name,
                typeof read === 'function'
                    ? (...args: unknown[]) => {
                          if (!down) return (read as (...args: unknown[]) => unknown).apply(store, args)
                          asked()

                          return new Promise(() => {})
                      }
                    : read
            ])
        ) as unknown as Store
        app = build({ store: hanging })
        // One press while all is well, which takes the language from the card's own channel.
        expect(linkIn(await addonMessage(await send()))).toBeDefined()
        clock.advance(61_000)
        down = true
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

        const nextRead = () =>
            new Promise<void>((resolve) => {
                asked = resolve
            })
        /** The answer once the connection and then the language have each had their time. */
        async function answered(sent?: Sent) {
            const connectionRead = nextRead()
            const response = send(sent)
            await connectionRead
            const languageRead = nextRead()
            await vi.advanceTimersByTimeAsync(3000)
            await languageRead
            await vi.advanceTimersByTimeAsync(1000)

            return (await addonMessage(await response)).text
        }

        expect(await answered()).toBe(strings('th').chat.press.failed)
        expect(await answered({ body: chat.addonEvent('message', { user: USER }) })).toBe(
            strings('th').chat.message.couldNotCheck
        )
    })
})

describe('a message to the app', () => {
    const AUDIENCE = 'client.apps.googleusercontent.com'
    let hook: string

    /** Alice, a member of the organization, and a connection that takes her token for who she is. */
    beforeEach(async () => {
        const id = ids.next()
        const at = clock.now().getTime()

        sql('INSERT INTO auth_organization (id, name, slug, created_at) VALUES (?, ?, ?, ?)').run(
            orgId,
            'Acme',
            'acme',
            at
        )
        sql(
            'INSERT INTO auth_user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)'
        ).run(id, 'Alice', 'alice@acme.test', at, at)
        sql(
            "INSERT INTO auth_member (id, organization_id, user_id, role, created_at) VALUES (?, ?, ?, 'member', ?)"
        ).run(ids.next(), orgId, id, at)
        people.set(id, { id, active: orgId, roles: { [orgId]: 'member' } })
        hook = await connect({ config: { signer: chat.addonSigner, userTokenAudiences: [AUDIENCE] } })
    })

    /** Of a Workspace domain, `hd`, so Google is the authority for the address. */
    const userToken = (claims: object = { hd: 'acme.test' }) =>
        chat.idToken({
            email: 'alice@acme.test',
            email_verified: true,
            sub: '1001',
            aud: AUDIENCE,
            ...claims
        })
    const say = async (body: Record<string, unknown>) =>
        send({
            hook,
            token: await chat.idToken({
                email: chat.addonSigner,
                email_verified: true,
                aud: `${BASE}/hooks/${hook}`
            }),
            body
        })

    it('reads nothing of a member through a connection that was only kept', async () => {
        let gone = false
        const getInboundConnection: Store['getInboundConnection'] = (id) =>
            gone ? Promise.reject(new Error('The database is away.')) : store.getInboundConnection(id)
        const members = vi.fn(store.memberByVerifiedEmail)
        app = build({ store: { ...store, getInboundConnection, memberByVerifiedEmail: members } })
        const body = chat.addonEvent('message', { user: USER, userIdToken: await userToken() })
        await say(body)
        expect(members).toHaveBeenCalled()
        members.mockClear()
        gone = true

        expect((await addonMessage(await say(body))).text).toBe(
            'Grant could not check this just now. Ask again in a moment, or open Grant.'
        )
        expect(members).not.toHaveBeenCalled()
    })

    it.each(['message', 'added', 'command'] as const)('answers a member privately, on %s', async (kind) => {
        const response = await say(chat.addonEvent(kind, { user: USER, userIdToken: await userToken() }))
        const message = await addonMessage(response)

        expect(message.privateMessageViewer).toEqual({ name: 'users/1001' })
        // No channel of the published configuration is this space.
        expect(message.text).toContain('No project posts cards to this space through this connection')
        expect(linkIn(message)?.url).toBe(`${BASE}/projects?org=${orgId}`)
    })

    it('answers in a direct message plainly, and keeps a tag’s markup as text', async () => {
        sql("UPDATE release SET tag = '<users/all>' WHERE id = ?").run(releaseId)

        const event = chat.addonEvent('command', { user: USER, userIdToken: await userToken() })
        const payload = (event.chat as { appCommandPayload: { space: object } }).appCommandPayload

        payload.space = { name: 'spaces/DM1', spaceType: 'DIRECT_MESSAGE', singleUserBotDm: true }

        const message = await addonMessage(await say(event))

        expect(message.privateMessageViewer).toBeUndefined()
        expect(message.text).toContain('• <\u200Busers/all> (Web, just now)')
        expect(message.text).not.toContain('<users')
    })

    it('answers privately, and of that space only, in a direct message between two people', async () => {
        const event = chat.addonEvent('command', { user: USER, userIdToken: await userToken() })
        const payload = (event.chat as { appCommandPayload: { space: object } }).appCommandPayload

        payload.space = { name: 'spaces/DM2', spaceType: 'DIRECT_MESSAGE', singleUserBotDm: false }

        const message = await addonMessage(await say(event))

        expect(message.privateMessageViewer).toEqual({ name: 'users/1001' })
        expect(message.text).not.toContain('v1.2.0')
    })

    it('answers once where being added comes with the message that added it', async () => {
        const userIdToken = await userToken()
        const response = await say(
            chat.addonEvent('added', { user: USER, userIdToken, interactionAdd: true })
        )

        expect(await response.json()).toEqual({})
    })

    it('shows nothing for an address Google is not the authority for', async () => {
        const userIdToken = await userToken({})
        const message = await addonMessage(await say(chat.addonEvent('message', { user: USER, userIdToken })))

        expect(message.text).toContain('Grant cannot tell from this message who you are')
        // No setting would change this.
        expect(message.text).not.toContain('User token audiences')
    })

    it('shows nothing to who sends no token of their own, and says what an admin checks', async () => {
        const message = await addonMessage(await say(chat.addonEvent('message', { user: USER })))

        expect(message.text).toContain('Grant cannot tell from this message who you are')
        expect(message.text).toContain('the scope to read the user’s email')
        expect(message.text).not.toContain('v1.2.0')
    })

    it('names the setting where the connection does not allow the add-on’s user tokens', async () => {
        hook = await connect({ config: { signer: chat.addonSigner } })
        const userIdToken = await userToken()
        const message = await addonMessage(await say(chat.addonEvent('message', { user: USER, userIdToken })))

        expect(message.text).toContain('Grant cannot tell from this message who you are')
        expect(message.text).toContain('“User token audiences” on the Google Chat connection')
        expect(message.text).toContain('OAuth client ID, as the Google Cloud console shows it')
        // The token's own audience is never offered: it may be another app's. Nor is the address.
        expect(message.text).not.toContain(AUDIENCE)
        expect(message.text).not.toContain('alice@acme.test')
        expect(message.text).not.toContain('v1.2.0')
    })

    it('shows nothing in a plain Chat app', async () => {
        const id = await connect({ config: { signer: CHAT_SYSTEM_SIGNER, audiences: ['123456789012'] } })
        const response = await send({
            hook: id,
            token: await chat.systemToken(),
            body: chat.chatAppEvent('MESSAGE', { user: USER })
        })
        const message = (await response.json()) as Message

        expect(message.privateMessageViewer).toEqual({ name: 'users/1001' })
        expect(message.text).toContain('Grant cannot tell from this message who you are')
        expect(message.text).not.toContain('User token audiences')
    })
})

describe('the hook route', () => {
    /** A body that says whether anything read it. */
    const watched = () => {
        const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
            controller.enqueue(new TextEncoder().encode('{}'))
            controller.close()
        })

        return { pull, stream: new ReadableStream({ pull }, { highWaterMark: 0 }) }
    }
    const raw = (authorization: string | undefined, stream: ReadableStream) =>
        app.request(
            new Request(`${BASE}/hooks/${connectionId}`, {
                method: 'POST',
                headers: authorization ? { authorization } : {},
                body: stream,
                duplex: 'half'
            } as RequestInit)
        )

    it('answers one 404 for a connection it does not serve', async () => {
        const off = await connect({})

        sql(`UPDATE connection SET status = 'disabled' WHERE id = '${off}'`).run()
        const github = await connect({ kind: 'github', config: {} })
        const answers = new Set<string>()

        for (const hook of [ids.next(), 'not-an-id', off, github]) {
            const response = await send({ hook })

            expect(response.status).toBe(404)
            answers.add(((await response.json()) as { detail: string }).detail)
        }

        expect(answers.size).toBe(1)
        expect(logged()).not.toContain('not-an-id')
    })

    it('reads no byte of a request whose token does not pass (PV-29)', async () => {
        for (const authorization of [undefined, 'Bearer not-a-jwt', `Bearer ${await chat.systemToken()}`]) {
            const body = watched()
            const response = await raw(authorization, body.stream)

            expect(response.status).toBe(401)
            expect(body.pull).not.toHaveBeenCalled()
        }

        expect(lines.filter((line) => line.message.includes('refused'))).toHaveLength(3)
        expect(logged()).not.toContain('Bearer')
    })

    it('answers 503 when Google’s keys cannot be loaded, so that Chat may send again', async () => {
        chat.failNext('jwks', { network: 'connect' })
        const response = await send()

        expect(response.status).toBe(503)
        expect(response.headers.get('retry-after')).toBe('5')
    })

    it('gives up on a check that takes too long, with 503', async () => {
        // As SafeFetch ends a request whose caller's time is up.
        const stalled: SafeFetch = (_, init) =>
            new Promise<Response>((_resolve, reject) =>
                init?.signal?.addEventListener('abort', () =>
                    reject(
                        new ConnectorError('timeout', 'Google did not answer in time.', {
                            retryable: true,
                            sentToProvider: 'unknown'
                        })
                    )
                )
            )
        const runtime = {
            store,
            vault: { open: () => '' },
            http: stalled,
            baseUrl: BASE,
            clock,
            log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
            kv: memoryKv(clock)
        }

        app = build({ runtime, timeoutMs: 20 })
        expect((await send()).status).toBe(503)
    })

    it('answers 413 for a body over its limit, only once the token has passed', async () => {
        const big = JSON.stringify({ ...pressed(), padding: 'x'.repeat(MAX_HOOK_BODY) })

        expect((await send({ body: big })).status).toBe(413)
        expect((await send({ body: big, token: 'not-a-jwt' })).status).toBe(401)
    })

    it('refuses a declared length over the limit without reading the body', async () => {
        const body = watched()
        const response = await app.request(
            new Request(`${BASE}/hooks/${connectionId}`, {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${await addonToken()}`,
                    'content-length': String(MAX_HOOK_BODY + 1)
                },
                body: body.stream,
                duplex: 'half'
            } as RequestInit)
        )

        expect(response.status).toBe(413)
        expect(body.pull).not.toHaveBeenCalled()
    })

    it('answers 400 for an event it cannot read', async () => {
        for (const body of ['{not json', pressed({ op: 'run' })]) {
            const response = await send({ body })

            expect(response.status).toBe(400)
            expect(await response.json()).toMatchObject({ code: 'hook.unreadable' })
        }
    })

    it('takes 600 verified requests a minute from a connection', async () => {
        const token = await addonToken()
        const body = chat.addonEvent('added', { user: USER })

        const deliver = () => send({ token, body })

        expect((await asIfSent(599, deliver)).status).toBe(200)
        expect((await deliver()).status).toBe(200)

        const response = await deliver()

        expect(response.status).toBe(429)
        expect(response.headers.get('retry-after')).toBe('60')
        clock.advance(60_000)
        expect((await send({ body })).status).toBe(200)
    })

    // Behind one proxy every request has one address, Google's with them.
    it('never turns a verified request away for what others sent from the same address', async () => {
        const junk = () => send({ token: 'junk' })

        expect((await asIfSent(59, junk)).status).toBe(401)
        expect((await junk()).status).toBe(401)

        const before = lines.length
        const over = await junk()

        expect(over.status).toBe(429)
        expect(over.headers.get('retry-after')).toBe('60')
        // Neither the route nor the connector writes a line for it.
        expect(lines).toHaveLength(before)
        expect((await send()).status).toBe(200)
        expect((await send({ token: 'junk', address: '203.0.113.2' })).status).toBe(401)
        clock.advance(60_000)
        expect((await send({ token: 'junk' })).status).toBe(401)
    })

    it('says once that it stops logging refusals', async () => {
        for (let n = 0; n < 70; n++) await send({ token: null })

        expect(lines.filter((line) => line.message.includes('without a log line'))).toHaveLength(1)
        expect(lines.filter((line) => line.message.includes('refused a request'))).toHaveLength(60)
    })

    it('keeps a 2001:db8::/64 apart from the next one', async () => {
        await asIfSent(60, () => send({ token: null, address: '2001:db8:0:1::1' }))

        expect((await send({ token: null, address: '2001:db8:0:1::2' })).status).toBe(429)
        expect((await send({ token: null, address: '2001:db8:0:2::1' })).status).toBe(401)
    })

    type Source = NonNullable<ConstructorParameters<typeof ReadableStream<Uint8Array>>[0]>
    /** A verified request whose body is what `pull` makes of it. */
    const verified = async (pull: NonNullable<Source['pull']>) =>
        app.request(
            new Request(`${BASE}/hooks/${connectionId}`, {
                method: 'POST',
                headers: { authorization: `Bearer ${await addonToken()}` },
                body: new ReadableStream({ pull }, { highWaterMark: 0 }),
                duplex: 'half'
            } as RequestInit)
        )
    const written = (message: string) => lines.filter((line) => line.message.includes(message))

    it('answers 408 when the body of a verified request does not arrive in time', async () => {
        app = build({ timeoutMs: 100 })
        const response = await verified(() => new Promise<void>(() => {}))

        expect(response.status).toBe(408)
        expect(await response.json()).toMatchObject({ code: 'hook.body_not_received' })
    })

    it('answers 400 for a sender that goes away mid-body, with a warning and no error', async () => {
        const response = await verified((controller) => controller.error(new Error('aborted')))

        expect(response.status).toBe(400)
        expect(written('ended before its body arrived')).toEqual([
            expect.objectContaining({ level: 'warn', fields: { connectionId } })
        ])
        expect(lines.filter((line) => line.level === 'error')).toEqual([])
    })

    it('counts a verified request before its body is read, one too large with it', async () => {
        const big = JSON.stringify({ ...pressed(), padding: 'x'.repeat(MAX_HOOK_BODY) })
        const token = await addonToken()

        const oversized = () => send({ token, body: big })

        expect((await asIfSent(599, oversized)).status).toBe(413)
        expect((await oversized()).status).toBe(413)

        const body = watched()
        const response = await raw(`Bearer ${token}`, body.stream)

        expect(response.status).toBe(429)
        expect(response.headers.get('retry-after')).toBe('60')
        expect(body.pull).not.toHaveBeenCalled()
    })

    it('fetches Google’s keys once for requests that arrive together', async () => {
        const forged = `${(await addonToken()).split('.').slice(0, 2).join('.')}.c2lnbmF0dXJl`
        const answers = await Promise.all(Array.from({ length: 20 }, () => send({ token: forged })))

        expect(new Set(answers.map((response) => response.status))).toEqual(new Set([401]))
        expect(chat.counts.jwks).toBe(1)
    })

    /** A runtime whose requests to Google are `http`, its connector's lines in `lines`. */
    const reaching = (http: SafeFetch) => {
        const say = (level: string) => (message: string) => void lines.push({ level, message })

        return {
            store,
            vault: { open: () => '' },
            http,
            baseUrl: BASE,
            clock,
            log: { debug: say('debug'), info: say('info'), warn: say('warn'), error: say('error') },
            kv: memoryKv(clock)
        }
    }

    it('limits the lines written while Google’s keys cannot be loaded, and still answers 503', async () => {
        const stalled: SafeFetch = async () => {
            throw new ConnectorError('unavailable', 'Google is away.', {
                retryable: true,
                sentToProvider: 'unknown'
            })
        }
        app = build({ runtime: reaching(stalled) })
        const token = await addonToken()

        for (let n = 0; n < 80; n++) expect((await send({ token })).status).toBe(503)

        expect(written('could not check a request')).toHaveLength(60)
        expect(written('signing keys could not be loaded')).toHaveLength(60)
        expect(written('not logged for a minute')).toHaveLength(1)
        clock.advance(60_000)
        lines = []
        await send()
        expect(written('could not check a request')).toHaveLength(1)
    })

    it('caps the connector’s lines for a connection, however many addresses send', async () => {
        app = build({
            runtime: reaching(async () => {
                throw new ConnectorError('unavailable', 'Google is away.', {
                    retryable: true,
                    sentToProvider: 'unknown'
                })
            })
        })
        const token = await addonToken()

        for (let n = 0; n < 320; n++) await send({ token, address: `10.0.${n % 2}.${n % 250}` })

        expect(written('signing keys could not be loaded')).toHaveLength(300)
    })

    it('answers 503 at once after Google did not answer in the time a request has', async () => {
        // The request's 10 s and the fetch's 4 s, twenty times shorter.
        const hanging = vi.fn<SafeFetch>(
            (_, init) =>
                new Promise<Response>((_resolve, reject) => {
                    const end = () =>
                        reject(
                            new ConnectorError('timeout', 'No answer.', {
                                retryable: true,
                                sentToProvider: 'unknown'
                            })
                        )

                    setTimeout(end, (init?.timeoutMs ?? 15_000) / 20)
                    init?.signal?.addEventListener('abort', end)
                })
        )

        app = build({ runtime: reaching(hanging), timeoutMs: 500 })
        expect((await send()).status).toBe(503)
        expect((await send()).status).toBe(503)
        expect(hanging).toHaveBeenCalledTimes(1)
    })

    it('limits the connector’s own lines too when refused requests arrive together', async () => {
        const forged = `${(await addonToken()).split('.').slice(0, 2).join('.')}.c2lnbmF0dXJl`

        await Promise.all(Array.from({ length: 90 }, () => send({ token: forged })))

        expect(written('Rejected a request')).toHaveLength(60)
        expect(written('refused a request')).toHaveLength(60)
    })
})
