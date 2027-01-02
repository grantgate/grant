// SPDX-License-Identifier: Apache-2.0
// Testing a Google Chat connection (.plan/11 §5.2, §20): the settings buttons and replies need and the
// audience Chat must send, the service account when there is a key, the spaces the app is in, and the spaces
// and webhooks channels send to. A connection that only posts to incoming webhooks needs no key.

import type { ConnectionUses } from '@grantgate/connector-sdk'
import {
    createTestClock,
    createTestContext,
    type FakeChatFailure,
    type FakeChatRoute,
    fakeGoogleChat,
    untold
} from '@grantgate/connector-sdk/testing'
import { describe, expect, it } from 'vitest'
import { led, MAX_TARGETS } from './health.ts'
import { googleChat } from './index.ts'

const HOOK = 'https://grant.example.com/hooks/0193d1f2-0000-7000-8000-000000000001'

async function contextWith(
    config: (signer: string) => Record<string, unknown>,
    key?: 'json' | 'broken',
    {
        spaces = ['spaces/AAAA'],
        displayNames,
        fails,
        secrets = {}
    }: {
        spaces?: string[]
        displayNames?: Record<string, string>
        fails?: [FakeChatRoute, FakeChatFailure]
        secrets?: Record<string, string>
    } = {}
) {
    const clock = createTestClock()
    const chat = await fakeGoogleChat({ hookUrl: HOOK, spaces, displayNames, now: clock.now })

    if (fails) {
        chat.failNext(...fails)
    }

    return createTestContext({
        clock,
        fakes: chat.servers,
        baseUrl: 'https://grant.example.com',
        connection: {
            id: '0193d1f2-0000-7000-8000-000000000001',
            kind: 'google_chat',
            config: config(chat.addonSigner)
        },
        secrets: {
            ...secrets,
            ...(key === 'json' && { SERVICE_ACCOUNT_KEY: chat.serviceAccount.json }),
            ...(key === 'broken' && { SERVICE_ACCOUNT_KEY: 'not a key' })
        }
    })
}

/** A connection of an add-on, set up to post as the app. */
const setUp = (options?: Parameters<typeof contextWith>[2]) =>
    contextWith((signer) => ({ signer }), 'json', options)

/** The checks as the connector answers them, what names their sentences included. */
const named = googleChat.test as NonNullable<typeof googleChat.test>
/** The same in English alone, once each name is seen to tell nothing that the English does not. */
const test: typeof named = async (ctx, uses) =>
    (await named(ctx, uses)).map(({ words, ...check }) => {
        const { message } = check

        expect(untold({ message, hint: message, words }), message).toEqual([])

        return check
    })
/** The ids of each check's message sentences. */
const ids = async (...given: Parameters<typeof named>) =>
    (await named(...given)).map(
        ({ words }) =>
            words &&
            ('id' in words ? words.id : words.message?.map((each) => ('id' in each ? each.id : 'english')))
    )

/** Runs `around` in place of each request the context makes; `send` is the request itself. */
function intercept(
    context: Awaited<ReturnType<typeof setUp>>,
    around: (url: string, send: () => Promise<Response>) => Promise<Response>
) {
    const http = context.http
    context.http = Object.assign(
        (...args: Parameters<typeof http>) => around(String(args[0]), () => http(...args)),
        { recorder: http.recorder }
    )
}

const uses = (...channels: Array<[usedBy: string, address: string, mode?: 'app' | 'webhook']>) =>
    ({
        channels: channels.map(([usedBy, address, mode = 'app']) => ({ usedBy, address, mode }))
    }) satisfies ConnectionUses

describe('testing a Google Chat connection', () => {
    it('says what Chat must be given, that the account signs in, and which spaces the app is in', async () => {
        expect(await test(await setUp())).toEqual([
            { id: 'settings', status: 'ok', message: 'The settings buttons and replies need are complete.' },
            {
                id: 'audience',
                status: 'ok',
                message: expect.stringContaining('exactly this as the HTTP endpoint URL')
            },
            { id: 'service_account', status: 'ok', message: 'The service account can sign in.' },
            { id: 'spaces', status: 'ok', message: 'The app is in 1 space: spaces/AAAA.' }
        ])
    })

    it('warns that only incoming webhooks will work without the settings buttons need', async () => {
        expect(await test(await contextWith(() => ({})))).toEqual([
            {
                id: 'settings',
                status: 'warn',
                message: expect.stringContaining(
                    'Only incoming webhooks will work, not buttons or replies: The Google Chat connection has no signer.'
                )
            }
        ])
    })

    it('fails a service account key that cannot sign in, and says how to fix it', async () => {
        const checks = await test(await contextWith((signer) => ({ signer }), 'broken'))

        expect(checks).toMatchObject([{ id: 'settings' }, { id: 'audience' }, { status: 'fail' }])
        expect(checks[2]).toMatchObject({ id: 'service_account' })
        expect(checks[2]?.message).toContain('SERVICE_ACCOUNT_KEY')
    })

    it('warns that cards cannot be posted as the app without a service account key', async () => {
        expect(await test(await contextWith((signer) => ({ signer })))).toEqual([
            expect.objectContaining({ id: 'settings', status: 'ok' }),
            expect.objectContaining({ id: 'audience', status: 'ok' }),
            expect.objectContaining({
                id: 'service_account',
                status: 'warn',
                message: expect.stringContaining(
                    'Cards cannot be posted to spaces as the app without SERVICE_ACCOUNT_KEY'
                )
            })
        ])
    })

    it('warns, not fails, when Google cannot be reached for a moment', async () => {
        const checks = await test(await setUp({ fails: ['token', { status: 503 }] }))

        expect(checks[2]).toMatchObject({ id: 'service_account', status: 'warn' })
        expect(checks.map(({ id }) => id)).not.toContain('spaces')
    })

    it.each<[string, Record<string, unknown>, string, string]>([
        ['has the endpoint URL', { audiences: [HOOK, 'https://other.example.com/'] }, 'ok', HOOK],
        ['has another URL only', { audiences: ['https://other.example.com/'] }, 'warn', HOOK]
    ])('judges an add-on’s audience, which %s', async (_what, extra, status, said) => {
        const checks = await test(await contextWith((signer) => ({ signer, ...extra })))
        const audience = checks.find(({ id }) => id === 'audience')

        expect(audience).toMatchObject({ status, message: expect.stringContaining(said) })
    })

    it('says which project number a Chat app’s requests are taken for', async () => {
        const config = { signer: 'chat@system.gserviceaccount.com', audiences: ['123456789012'] }

        const checks = await test(await contextWith(() => config))

        expect(checks.find(({ id }) => id === 'audience')).toMatchObject({
            status: 'ok',
            message: expect.stringMatching(/project number 123456789012.*Project Number/)
        })
    })
})

describe('the spaces the app is in', () => {
    const spacesOf = async (options: Parameters<typeof setUp>[0]) =>
        (await test(await setUp(options))).find(({ id }) => id === 'spaces')

    it('names them as people do, on one line each', async () => {
        const check = await spacesOf({
            spaces: ['spaces/AAAA', 'spaces/BBBB'],
            displayNames: { 'spaces/AAAA': 'Releases\n\u202eof acme', 'spaces/BBBB': 'x'.repeat(200) }
        })

        expect(check?.message).toBe(
            `The app is in 2 spaces: Releases of acme (spaces/AAAA), ${'x'.repeat(60)} (spaces/BBBB).`
        )
    })

    it.each([
        [120, /^The app is in 120 spaces: .*spaces\/S19 and 100 more\.$/],
        [501, /^The app is in more than 500 spaces: /]
    ])('counts %i spaces over several pages', async (count, said) => {
        const spaces = Array.from({ length: count }, (_, index) => `spaces/S${index}`)

        expect((await spacesOf({ spaces }))?.message).toMatch(said)
    })

    it('says how to add the app where it is in none', async () => {
        expect(await spacesOf({ spaces: [] })).toMatchObject({
            status: 'ok',
            message: expect.stringContaining('Apps & integrations')
        })
    })

    it.each<[string, FakeChatFailure, RegExp]>([
        ['the app may not list them', { status: 403 }, /did not permit.*needs no further scope/],
        ['Google is down', { status: 503 }, /could not list the spaces/],
        ['something else answers', { status: 200, body: 'proxy' }, /without a list of spaces/]
    ])('warns, and breaks nothing, where %s', async (_why, failure, said) => {
        expect(await spacesOf({ fails: ['spaces', failure] })).toMatchObject({
            status: 'warn',
            message: expect.stringMatching(said)
        })
    })
})

describe('the channels that send through the connection', () => {
    const channelChecks = async (checks: Awaited<ReturnType<typeof test>>) =>
        checks.filter(({ id }) => id.startsWith('space:') || id.startsWith('webhook:'))

    it('quotes no URL written as a target, and says which channels have one', async () => {
        const url = (key: string) => `https://chat.googleapis.com/v1/spaces/A/messages?key=${key}&token=t-31`
        const context = await setUp()

        const checks = await test(
            context,
            uses(
                ['web/releases', url('k-31')],
                ['api/releases', url('k-32')],
                ['web/ops', url('k-33'), 'webhook']
            )
        )

        const told = (id: string, starts: string, channels: string) => ({
            id,
            status: 'fail',
            message: expect.stringMatching(new RegExp(`^${starts}.*Used by ${channels}\\.$`))
        })
        expect(await channelChecks(checks)).toEqual([
            told('space:(url)', 'A URL is written as the target of a channel', 'web/releases, api/releases'),
            told('webhook:(url)', 'A URL is written as the target of a webhook channel', 'web/ops')
        ])
        expect(JSON.stringify(checks)).not.toMatch(/k-3|t-31/)
        expect(context.http.recorder.requests.map(({ url }) => url).join()).not.toMatch(/k-3|t-31/)
    })

    it('checks each space once, and says which channels send there', async () => {
        const checks = await channelChecks(
            await test(
                await setUp(),
                uses(
                    ['web/releases', 'spaces/AAAA'],
                    ['api/releases', 'spaces/AAAA'],
                    ['web/ops', 'spaces/ZZZZ']
                )
            )
        )

        expect(checks).toEqual([
            {
                id: 'space:spaces/AAAA',
                status: 'ok',
                message: 'The app is in spaces/AAAA. Used by web/releases, api/releases.'
            },
            {
                id: 'space:spaces/ZZZZ',
                status: 'fail',
                message: expect.stringMatching(/Used by web\/ops\.$/)
            }
        ])

        const [joins, alone] = (
            await named(await setUp(), uses(['web/ops', 'spaces/ZZZZ'], ['a/b', 'spaces/AAAA']))
        )
            .filter(({ id }) => id.startsWith('space:'))
            .map(({ words }) => words)

        // Said last, after what to do, as the English has it.
        expect(joins).toEqual({
            message: [{ id: 'google_chat.not_member', params: { what: 'spaces/ZZZZ' } }],
            hint: [
                { id: 'google_chat.not_member', params: { what: 'spaces/ZZZZ' } },
                { id: 'google_chat.used_by', params: { channels: ['web/ops'] } }
            ]
        })
        expect(alone).toEqual({
            message: [{ id: 'google_chat.check.is_in', params: { space: 'spaces/AAAA' } }],
            hint: [{ id: 'google_chat.used_by', params: { channels: ['a/b'] } }]
        })
    })

    it('counts the channels a check leaves unnamed', async () => {
        const many = Array.from({ length: 12 }, (_, at) => [`web/c${at}`, 'spaces/ZZZZ'] as [string, string])
        const [check] = await channelChecks(await named(await setUp(), uses(...many)))
        const channels = many.slice(0, 10).map(([usedBy]) => usedBy)

        expect(check?.message).toMatch(/and 2 more\.$/)
        expect(check?.words).toMatchObject({
            hint: [
                { id: 'google_chat.not_member' },
                { id: 'google_chat.used_by_more', params: { channels, more: 2 } }
            ]
        })
        expect(untold({ message: check?.message, hint: check?.message, words: check?.words })).toEqual([])
    })

    it('names what each check says, so that a page can say it', async () => {
        expect(await ids(await setUp())).toEqual([
            ['google_chat.check.settings_complete'].join(),
            'google_chat.check.url_audience',
            'google_chat.check.signs_in',
            'google_chat.check.in'
        ])
        expect(await ids(await contextWith(() => ({})))).toEqual([
            ['google_chat.check.webhooks_only', 'google_chat.no_signer']
        ])
    })

    it('checks that a channel’s webhook secret holds a webhook, without showing it', async () => {
        const url = 'https://chat.googleapis.com/v1/spaces/AAAA/messages?key=k-value&token=t-value'
        const checks = await channelChecks(
            await test(
                await contextWith(() => ({}), undefined, { secrets: { OPS_WEBHOOK: url } }),
                uses(['web/ops', 'OPS_WEBHOOK', 'webhook'], ['web/qa', 'QA_WEBHOOK', 'webhook'])
            )
        )

        expect(checks).toMatchObject([
            { id: 'webhook:OPS_WEBHOOK', status: 'ok' },
            { id: 'webhook:QA_WEBHOOK', status: 'fail', message: expect.stringContaining('Used by web/qa.') }
        ])
        expect(JSON.stringify(checks)).not.toMatch(/k-value|t-value/)
    })

    const numbered = (count: number) => Array.from({ length: count }, (_, index) => `spaces/S${index}`)
    const sendingTo = (spaces: string[]) =>
        uses(...spaces.map((space, index): [string, string] => [`web/c${index}`, space]))

    it('checks only so many at a time, and the next ones a quarter of an hour on', async () => {
        const spaces = numbered(MAX_TARGETS + 2)
        const context = await setUp({ spaces })
        const first = await test(context, sendingTo(spaces))
        context.clock.advance(15 * 60_000)
        const second = await test(context, sendingTo(spaces))
        const seen = [...(await channelChecks(first)), ...(await channelChecks(second))].map(({ id }) => id)

        expect(await channelChecks(first)).toHaveLength(MAX_TARGETS)
        expect(new Set(seen).size).toBe(MAX_TARGETS + 2)
        // Reaching the limit is nothing wrong with the connection.
        expect(first.filter(({ status }) => status !== 'ok')).toEqual([])
        expect(first.at(-1)).toEqual({
            id: 'channels',
            status: 'ok',
            message: `${MAX_TARGETS} of the ${MAX_TARGETS + 2} spaces and webhooks that channels send to were checked: a test checks at most ${MAX_TARGETS}, and later ones take the rest.`
        })
    })

    it('says where there are more channels than it was given', async () => {
        const checks = await test(await setUp(), { ...sendingTo(['spaces/AAAA']), more: true })

        expect(checks.at(-1)).toEqual({
            id: 'channels',
            status: 'ok',
            message: 'Channels after the first 1 were not read, so where they send is not checked.'
        })
    })

    it('counts among those read the channels its caller judged itself', async () => {
        const uses = { ...sendingTo(['spaces/AAAA']), more: true, read: 500 }

        expect((await test(await setUp(), uses)).at(-1)?.message).toBe(
            'Channels after the first 500 were not read, so where they send is not checked.'
        )
    })

    it('asks about a few spaces at once, and keeps their order', async () => {
        const spaces = numbered(12)
        const context = await setUp({ spaces })
        let open = 0
        let most = 0
        intercept(context, async (_url, send) => {
            open += 1
            most = Math.max(most, open)
            await new Promise((resolve) => setTimeout(resolve, 5))

            try {
                return await send()
            } finally {
                open -= 1
            }
        })
        const checks = await channelChecks(await test(context, sendingTo(spaces)))

        expect(most).toBe(5)
        expect(checks.map(({ id }) => id)).toEqual(spaces.map((space) => `space:${space}`))
    })

    it('says which spaces it had no time to ask about, and does not warn of it', async () => {
        const spaces = numbered(12)
        const context = await setUp({ spaces })
        intercept(context, (url, send) => {
            if (/spaces\/S\d+$/.test(url)) context.clock.advance(10_000)

            return send()
        })
        const checks = await channelChecks(await test(context, sendingTo(spaces)))
        const left = checks.filter(({ message }) => message.includes('was not checked'))

        expect(checks.filter(({ status }) => status !== 'ok')).toEqual([])
        expect(left.map(({ id }) => id)).toEqual(spaces.slice(5).map((space) => `space:${space}`))
        expect(left[0]?.message).toBe(
            'spaces/S5 was not checked: Google Chat answered too slowly for this test to reach it. Used by web/c5.'
        )
    })

    it.each([
        [
            'before the list',
            'spaces/AAAA',
            'The spaces the app is in were not listed: this test ran out of time.'
        ],
        ['between its pages', '/spaces?', /^The app is in more than 100 spaces: /]
    ])('does not warn of spaces it had no time to list: %s', async (_when, at, message) => {
        const context = await setUp({ spaces: ['spaces/AAAA', ...numbered(100)] })
        const over = new AbortController()
        context.signal = over.signal
        intercept(context, async (url, send) => {
            const response = await send()

            if (url.includes(at)) over.abort()

            return response
        })
        const checks = await test(context, sendingTo(['spaces/AAAA']))

        expect(checks.find(({ id }) => id === 'spaces')).toEqual({
            id: 'spaces',
            status: 'ok',
            message: expect.stringMatching(message)
        })
    })
})

describe('a list of spaces that could not be read', () => {
    it('keeps what to do about it, and takes no English phrase into a sentence', async () => {
        const ctx = await setUp({ fails: ['spaces', { status: 429 }] })

        const check = (await named(ctx)).find(({ id }) => id === 'spaces')

        expect(check?.words).toEqual({
            message: [{ id: 'google_chat.check.spaces_unlisted' }, { id: 'google_chat.limiting_list' }],
            hint: [{ id: 'google_chat.limiting_list' }]
        })
    })

    it('quotes a reason that names no sentence', () => {
        const lead = { message: 'Could not list.', words: { id: 'google_chat.check.spaces_unlisted' } }

        expect(led(lead, { message: 'Something else.' })).toEqual({
            message: 'Could not list. Something else.',
            words: { message: [lead.words, { english: 'Something else.' }] }
        })
    })
})
