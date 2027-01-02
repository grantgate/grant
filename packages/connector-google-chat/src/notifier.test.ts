// SPDX-License-Identifier: Apache-2.0
// Posting, updating and answering in Google Chat (.plan/11 §20.5–§20.10) against the fake Chat API, and
// the old bot's behaviours this connector keeps (15 §4.7: BH-01, BH-05, BH-08, BH-15, BH-16, BH-17).

import { type CardDocument, type CardInput, defaultCards, renderCard } from '@grantgate/card-model'
import { ConnectorError, type InteractionContext, type Notifier } from '@grantgate/connector-sdk'
import { createTestClock, createTestContext, fakeGoogleChat, linkIn } from '@grantgate/connector-sdk/testing'
import { describe, expect, it, vi } from 'vitest'
import { googleChat } from './index.ts'

const HOOK = 'https://grant.example.com/hooks/0193d1f2-0000-7000-8000-000000000001'

const input = (overrides: Partial<CardInput> = {}): CardInput => ({
    cardKey: 'release:r1',
    rev: 7,
    locale: 'en',
    context: {
        project: { name: 'Acme Web' },
        release: { tag: 'v1.4.2', commit: { shortSha: 'a1b2c3d4e' } },
        recommendations: [{ name: 'Deploy · Staging' }]
    },
    lists: {
        authors: [{ name: 'Alice', commits: 3 }],
        changes: [{ sha: 'a1b2c3d4e5', shortSha: 'a1b2c3d4e', message: 'Fix <b>login</b> & signup' }]
    },
    buttons: {
        auto: [
            {
                label: 'Deploy · Staging',
                style: 'primary',
                recommended: true,
                payload: { op: 'run', releaseId: 'r1', actionId: 'deploy', environmentId: 'staging', rev: 7 },
                url: null
            }
        ]
    },
    // No release notes or build log: the card must still be valid (BH-01, PV-06).
    urls: { openInGrant: 'https://grant.example.com/acme-web/releases/v1.4.2' },
    ...overrides
})

const readyCard = (overrides?: Partial<CardInput>): CardDocument =>
    renderCard(defaultCards('en')['release.ready'], input(overrides))

async function setup(options: { config?: Record<string, unknown>; secrets?: Record<string, string> } = {}) {
    const clock = createTestClock()
    const chat = await fakeGoogleChat({
        hookUrl: HOOK,
        spaces: ['spaces/AAAA'],
        directMessages: { 'users/1001': 'spaces/DM1' },
        now: clock.now
    })
    const ctx = createTestContext({
        clock,
        fakes: chat.servers,
        connection: { kind: 'google_chat', config: { signer: chat.addonSigner, ...options.config } },
        // The same object, so a test can change a secret while the connection is in use.
        secrets: Object.assign(options.secrets ?? {}, {
            SERVICE_ACCOUNT_KEY: options.secrets?.SERVICE_ACCOUNT_KEY ?? chat.serviceAccount.json
        })
    })

    return { chat, ctx, notifier: googleChat.create(ctx).notifier as Required<Notifier> }
}

const actor = {
    provider: 'google_chat',
    externalId: 'users/1001',
    emailVerified: true,
    identityProven: true
} as const
const context: InteractionContext = {
    actor,
    channel: 'spaces/AAAA',
    messageRef: { name: 'spaces/AAAA/messages/m1' },
    requestSigned: false
}

describe('render', () => {
    it('sends presses to the hook URL for an add-on and to `grant` for a plain Chat app', async () => {
        const addon = await setup()
        const plain = await setup({
            config: { signer: 'chat@system.gserviceaccount.com', audiences: ['123456789012'] }
        })
        const functionOf = (notifier: Notifier) =>
            /"function":"([^"]+)"/.exec(
                JSON.stringify(notifier.render(readyCard(), { mode: 'app' }).body)
            )?.[1]

        expect(functionOf(addon.notifier)).toBe(HOOK)
        expect(functionOf(plain.notifier)).toBe('grant')
    })

    it('lists the card’s button payloads in order, and escapes HTML in values (BH-17)', async () => {
        const { notifier } = await setup()
        const message = notifier.render(readyCard(), { mode: 'app' })

        expect(message.buttons).toEqual([
            { op: 'run', releaseId: 'r1', actionId: 'deploy', environmentId: 'staging', rev: 7 }
        ])
        expect(JSON.stringify(message.body)).toContain('Fix &lt;b&gt;login&lt;/b&gt; &amp; signup')
    })
})

describe('post and update', () => {
    it('posts a card Chat accepts, signing in once for several messages', async () => {
        const { chat, notifier } = await setup()
        const message = notifier.render(readyCard(), { mode: 'app' })

        expect(await notifier.post({ mode: 'app', address: 'spaces/AAAA' }, message)).toEqual({
            name: 'spaces/AAAA/messages/m1'
        })
        await notifier.post({ mode: 'app', address: 'spaces/AAAA' }, message)

        expect(chat.counts.token).toBe(1)
        expect(chat.messages[0]?.body).toMatchObject({ fallbackText: 'Release ready · Acme Web · v1.4.2' })
        expect(chat.messages[0]?.body).not.toHaveProperty('text')
    })

    it('replies in a thread by key in the body', async () => {
        const { chat, ctx, notifier } = await setup()

        await notifier.post(
            { mode: 'app', address: 'spaces/AAAA' },
            notifier.render(readyCard(), { mode: 'app' }),
            { threadKey: 'grant-abc' }
        )

        expect(chat.messages[0]?.threadKey).toBe('grant-abc')
        expect(ctx.http.recorder.requests.at(-1)?.url).toContain(
            'messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD'
        )
    })

    it('updates the card in place (BH-08)', async () => {
        const { chat, ctx, notifier } = await setup()
        const ref = await notifier.post(
            { mode: 'app', address: 'spaces/AAAA' },
            notifier.render(readyCard(), { mode: 'app' })
        )
        const started = renderCard(defaultCards('en')['run.started'], {
            ...input(),
            status: 'running',
            buttons: {}
        })

        await notifier.update(ref, notifier.render(started, { mode: 'app' }))

        expect(chat.messages[0]?.updates).toBe(1)
        expect(JSON.stringify(chat.messages[0]?.body.cardsV2)).toContain('Running')
        // Cards only: with no `text`, the app's markup syntax setting changes nothing, on a post or an update.
        const sent = ctx.http.recorder.requests.filter((request) => request.url.includes('/messages'))

        expect(sent.map((request) => Object.keys(JSON.parse(request.body)).sort())).toEqual([
            ['cardsV2', 'fallbackText'],
            ['cardsV2']
        ])
    })

    it('says what to fix when the app is not in the space (BH-16)', async () => {
        const { notifier } = await setup()
        const error = (await notifier
            .post({ mode: 'app', address: 'spaces/BBBB' }, notifier.render(readyCard(), { mode: 'app' }))
            .catch((caught) => caught)) as ConnectorError

        expect(error).toMatchObject({
            code: 'permission_denied',
            message: 'The Grant app cannot reach spaces/BBBB: it is not a member of it.',
            options: { hint: expect.stringContaining('Apps & integrations'), sentToProvider: 'yes' }
        })
    })

    it('passes on Chat’s rate limit with its wait', async () => {
        const { chat, ctx, notifier } = await setup()

        chat.failNext('create', {
            status: 429,
            body: { error: { code: 429, message: 'Quota exceeded', status: 'RESOURCE_EXHAUSTED' } },
            headers: { 'retry-after': '2' }
        })
        const error = (await notifier
            .post({ mode: 'app', address: 'spaces/AAAA' }, notifier.render(readyCard(), { mode: 'app' }))
            .catch((caught) => caught)) as ConnectorError

        expect(error).toMatchObject({
            code: 'rate_limited',
            options: { retryable: true, retryAfterMs: 2000 }
        })
        expect(ctx.logs).toEqual([])
    })

    it('signs in again after Chat refuses a token', async () => {
        const { chat, notifier } = await setup()
        const message = notifier.render(readyCard(), { mode: 'app' })

        await notifier.post({ mode: 'app', address: 'spaces/AAAA' }, message)
        chat.failNext('create', {
            status: 401,
            body: { error: { code: 401, message: 'Invalid credentials' } }
        })
        await notifier.post({ mode: 'app', address: 'spaces/AAAA' }, message).catch(() => undefined)
        await notifier.post({ mode: 'app', address: 'spaces/AAAA' }, message)

        expect(chat.counts.token).toBe(2)
    })

    it('signs in again and retries once when Chat refuses a cached token', async () => {
        const { chat, notifier } = await setup()
        const message = notifier.render(readyCard(), { mode: 'app' })
        const refused = { status: 401, body: { error: { code: 401, message: 'Invalid credentials' } } }

        await notifier.post({ mode: 'app', address: 'spaces/AAAA' }, message)
        chat.failNext('create', refused)

        expect(await notifier.post({ mode: 'app', address: 'spaces/AAAA' }, message)).toEqual({
            name: 'spaces/AAAA/messages/m2'
        })
        expect(chat.counts.token).toBe(2)

        // Refused again with a fresh token: that is Chat's answer, with its fix.
        chat.failNext('create', refused)
        chat.failNext('create', refused)
        await expect(notifier.post({ mode: 'app', address: 'spaces/AAAA' }, message)).rejects.toMatchObject({
            code: 'auth_failed',
            message: 'Google Chat did not accept Grant’s access token, even after signing in again.',
            options: { hint: expect.stringContaining('Chat API is enabled') }
        })
    })

    it('refuses a client email setting that names another account than the JSON key', async () => {
        const { notifier } = await setup({ config: { clientEmail: 'old-sa@acme.iam.gserviceaccount.com' } })

        await expect(
            notifier.post(
                { mode: 'app', address: 'spaces/AAAA' },
                notifier.render(readyCard(), { mode: 'app' })
            )
        ).rejects.toMatchObject({
            code: 'auth_failed',
            message: expect.stringContaining('old-sa@acme.iam.gserviceaccount.com'),
            options: { hint: expect.stringContaining('Clear the client email') }
        })
    })

    it.each([
        [
            'a disabled Chat API by its reason',
            'create',
            {
                status: 403,
                body: {
                    error: {
                        code: 403,
                        status: 'PERMISSION_DENIED',
                        message: 'Permission denied.',
                        details: [{ reason: 'SERVICE_DISABLED' }]
                    }
                }
            },
            'permission_denied',
            'APIs & Services'
        ],
        [
            'a disabled Chat API by its message',
            'create',
            {
                status: 403,
                body: {
                    error: {
                        code: 403,
                        status: 'PERMISSION_DENIED',
                        message: 'Google Chat API has not been used in project 1 before or it is disabled.'
                    }
                }
            },
            'permission_denied',
            'APIs & Services'
        ],
        [
            'a quota 403',
            'create',
            {
                status: 403,
                body: { error: { code: 403, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' } }
            },
            'rate_limited',
            'one message per second'
        ]
    ] as const)('explains %s with its own fix', async (_, route, failure, code, hint) => {
        const { chat, notifier } = await setup()

        chat.failNext(route, failure)
        await expect(
            notifier.post(
                { mode: 'app', address: 'spaces/AAAA' },
                notifier.render(readyCard(), { mode: 'app' })
            )
        ).rejects.toMatchObject({ code, options: { hint: expect.stringContaining(hint) } })
    })

    it.each([
        [
            'a message Grant did not post',
            'The app cannot update a message it did not create.',
            'only update messages it posted'
        ],
        ['the app leaving the space', 'The caller is not a member of the space.', 'not a member of it']
    ])('explains a 403 on update as %s only when Chat says so', async (_, said, explained) => {
        const { chat, notifier } = await setup()
        const ref = await notifier.post(
            { mode: 'app', address: 'spaces/AAAA' },
            notifier.render(readyCard(), { mode: 'app' })
        )

        chat.failNext('patch', {
            status: 403,
            body: { error: { code: 403, status: 'PERMISSION_DENIED', message: said } }
        })
        await expect(
            notifier.update(ref, notifier.render(readyCard(), { mode: 'app' }))
        ).rejects.toMatchObject({
            message: expect.stringContaining(explained)
        })
    })

    it('explains a project with no Chat app, on posts and on direct messages', async () => {
        const { chat, notifier } = await setup()
        const missing = {
            status: 404,
            body: { error: { code: 404, status: 'NOT_FOUND', message: 'Google Chat app not found.' } }
        }
        const message = notifier.render(readyCard(), { mode: 'app' })

        chat.failNext('create', missing)
        await expect(notifier.post({ mode: 'app', address: 'spaces/AAAA' }, message)).rejects.toMatchObject({
            message: 'The service account’s Cloud project has no Google Chat app configured.',
            options: { hint: expect.stringContaining('Configuration') }
        })

        chat.failNext('dm', missing)
        await expect(notifier.sendDm({ externalId: 'users/1001' }, message)).rejects.toMatchObject({
            message: 'The service account’s Cloud project has no Google Chat app configured.'
        })

        chat.failNext('dm', {
            status: 403,
            body: { error: { code: 403, status: 'PERMISSION_DENIED', message: 'denied' } }
        })
        await expect(notifier.sendDm({ externalId: 'users/1001' }, message)).rejects.toMatchObject({
            message: 'Grant cannot look up a direct message with users/1001.'
        })
    })

    it('explains a refused or missing lookup as the name, not as a card', async () => {
        const { chat, notifier } = await setup()
        const invalid = {
            status: 400,
            body: { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Invalid' } }
        }

        chat.failNext('space', invalid)
        chat.failNext('space', {
            status: 404,
            body: { error: { code: 404, status: 'NOT_FOUND', message: 'Not found' } }
        })
        const checks = await notifier.health([
            { mode: 'app', address: 'spaces/AAAA' },
            { mode: 'app', address: 'spaces/AAAA' }
        ])

        expect(checks[1]?.message).toContain('Check the name')
        expect(checks[1]?.message).not.toContain('Card Designer')
        expect(checks[2]?.message).toContain('still exists')
        expect(checks[2]?.message).not.toContain('message')
    })

    it('explains an update of a deleted message by posting again', async () => {
        const { chat, notifier } = await setup()
        const ref = await notifier.post(
            { mode: 'app', address: 'spaces/AAAA' },
            notifier.render(readyCard(), { mode: 'app' })
        )

        chat.failNext('patch', {
            status: 404,
            body: { error: { code: 404, status: 'NOT_FOUND', message: 'Not found' } }
        })
        await expect(
            notifier.update(ref, notifier.render(readyCard(), { mode: 'app' }))
        ).rejects.toMatchObject({
            message: expect.stringContaining('may have been deleted'),
            options: { hint: expect.stringContaining('posts the card again') }
        })
    })

    it('says a message was never sent when signing in failed first, whatever the sign-in said', async () => {
        const { chat, notifier } = await setup()
        const message = notifier.render(readyCard(), { mode: 'app' })

        chat.failNext('token', { status: 503 })
        await expect(notifier.post({ mode: 'app', address: 'spaces/AAAA' }, message)).rejects.toMatchObject({
            code: 'unavailable',
            options: { retryable: true, sentToProvider: 'no' }
        })
        expect(chat.counts.create).toBe(0)
    })

    it('says a message was never sent when its credentials could not be read', async () => {
        const { ctx, notifier, chat } = await setup()
        const message = notifier.render(readyCard(), { mode: 'app' })

        ctx.secrets.get = async () => {
            throw new Error('the vault is sealed')
        }
        await expect(notifier.post({ mode: 'app', address: 'spaces/AAAA' }, message)).rejects.toMatchObject({
            message: 'Signing in to Google failed unexpectedly.',
            options: {
                retryable: true,
                sentToProvider: 'no',
                hint: 'If it keeps happening, check that the service account key is complete and that Grant can reach oauth2.googleapis.com.',
                words: { id: 'google_chat.sign_in_failed' }
            },
            cause: expect.any(Error)
        })

        // A ConnectorError of the sign-in keeps what caused it.
        const cause = new Error('bound-secret')

        ctx.secrets.get = () =>
            Promise.reject(
                new ConnectorError('unavailable', 'No.', { retryable: true, sentToProvider: 'yes' }, cause)
            )
        await expect(notifier.post({ mode: 'app', address: 'spaces/AAAA' }, message)).rejects.toMatchObject({
            options: { sentToProvider: 'no' },
            cause
        })
        expect(chat.counts.create).toBe(0)
    })

    it('says Google is unavailable, not that it refused the key, when its token endpoint fails', async () => {
        const { chat, notifier } = await setup()

        chat.failNext('token', { status: 503, body: { error_description: 'bound-secret' } })

        await expect(
            notifier.post(
                { mode: 'app', address: 'spaces/AAAA' },
                notifier.render(readyCard(), { mode: 'app' })
            )
        ).rejects.toMatchObject({
            code: 'unavailable',
            message: `Google is unavailable (HTTP 503), so ${chat.serviceAccount.clientEmail} could not sign in.`,
            options: {
                retryable: true,
                sentToProvider: 'no',
                hint: 'Keep the key: this says nothing about it, and signing in works again once this passes.'
            }
        })
    })

    it.each([
        [429, 'rate_limited', 'is limiting sign-ins', 'google_chat.sign_in_limited'],
        [408, 'unavailable', 'is unavailable', 'google_chat.sign_in_unavailable']
    ] as const)(
        'takes HTTP %i from the token endpoint as passing, and keeps the key',
        async (status, code, said, id) => {
            const { chat, notifier } = await setup()

            chat.failNext('token', { status, headers: { 'retry-after': '30' } })

            await expect(
                notifier.post(
                    { mode: 'app', address: 'spaces/AAAA' },
                    notifier.render(readyCard(), { mode: 'app' })
                )
            ).rejects.toMatchObject({
                code,
                message: `Google ${said} (HTTP ${status}), so ${chat.serviceAccount.clientEmail} could not sign in.`,
                options: {
                    words: { id, params: { status, email: chat.serviceAccount.clientEmail } },
                    retryable: true,
                    sentToProvider: 'no',
                    retryAfterMs: 30_000,
                    hint: expect.stringContaining('Keep the key')
                }
            })
        }
    )

    it('points at a proxy when the sign-in answer holds no token', async () => {
        const { chat, notifier } = await setup()

        chat.failNext('token', { status: 200, body: {} })

        const [check] = await notifier.health([])

        expect(check?.message).toBe(
            'Google answered the sign-in without an access token. Check for a proxy between Grant and oauth2.googleapis.com that changes responses.'
        )
        expect(check?.words).toEqual({
            message: [{ id: 'google_chat.no_access_token' }],
            hint: [{ id: 'google_chat.no_access_token' }]
        })
    })

    it('warns, and does not fail, while an outage keeps the checks from passing', async () => {
        const { chat, notifier } = await setup()
        const space = { mode: 'app', address: 'spaces/AAAA' } as const
        const statuses = async () => (await notifier.health([space])).map((check) => [check.id, check.status])

        chat.failNext('space', { status: 503 })
        expect(await statuses()).toEqual([
            ['service_account', 'ok'],
            ['space:spaces/AAAA', 'warn']
        ])

        // No sign-in, so the space cannot be asked about: that passes too.
        chat.failNext('token', { status: 503 })
        expect(await statuses()).toEqual([
            ['service_account', 'warn'],
            ['space:spaces/AAAA', 'warn']
        ])
    })

    it('says of a rate limit only what is true in a test as well as for a card', async () => {
        const { chat, notifier } = await setup()

        chat.failNext('space', { status: 429 })

        expect((await notifier.health([{ mode: 'app', address: 'spaces/AAAA' }]))[1]?.message).toBe(
            'Google Chat is limiting requests for spaces/AAAA. Chat allows about one message per second in a space.'
        )
    })

    it('reports a key it could not read, even if reading it again would find none', async () => {
        const { ctx } = await setup()
        const read = vi.fn().mockRejectedValueOnce(new Error('bound-secret')).mockResolvedValue(undefined)

        ctx.secrets.getOptional = read
        const checks = (await googleChat.test?.(ctx)) ?? []

        expect(checks.map((check) => [check.id, check.status])).toEqual([
            ['settings', 'ok'],
            ['audience', 'ok'],
            ['service_account', 'fail']
        ])
        expect(read).toHaveBeenCalledTimes(1)
    })

    it('keeps what was found when a secret cannot be read', async () => {
        const { ctx, notifier } = await setup()
        const unreadable = () => Promise.reject(new Error('bound-secret'))
        const unexpected =
            'Grant met an unexpected error during this check. Test again; if it keeps failing, see the server log.'

        const words = { id: 'connection_check.unexpected' }

        ctx.secrets.getOptional = unreadable
        expect(await notifier.health([{ mode: 'webhook', address: 'WEBHOOK_RELEASES' }])).toEqual([
            { id: 'service_account', status: 'fail', message: unexpected, words },
            { id: 'webhook:WEBHOOK_RELEASES', status: 'fail', message: unexpected, words }
        ])

        // The connection test keeps its settings check, and says it once of the service account.
        const checks = (await googleChat.test?.(ctx)) ?? []

        expect(checks.map((check) => [check.id, check.status])).toEqual([
            ['settings', 'ok'],
            ['audience', 'ok'],
            ['service_account', 'fail']
        ])
        expect(JSON.stringify(checks) + JSON.stringify(ctx.logs)).not.toContain('bound-secret')
    })

    const broken = () => {
        throw new TypeError('bound-secret')
    }
    type Context = Awaited<ReturnType<typeof setup>>['ctx']
    const unexpected =
        'Grant met an unexpected error during this check. Test again; if it keeps failing, see the server log.'

    it.each<[string, string, (ctx: Context) => void]>([
        [
            'settings',
            'warn',
            (ctx) => Object.defineProperty(ctx.connection.config, 'signer', { get: broken })
        ],
        ['service_account', 'fail', (ctx) => Object.assign(ctx.crypto, { signJwtRs256: broken })],
        [
            'space:spaces/AAAA',
            'fail',
            (ctx) => {
                const http = ctx.http

                ctx.http = Object.assign(
                    async (...args: Parameters<typeof http>) =>
                        String(args[0]).includes('/spaces/') ? broken() : http(...args),
                    { recorder: http.recorder }
                )
            }
        ],
        [
            'registration',
            'warn',
            (ctx) => Object.defineProperty(ctx.connection.config, 'signer', { get: broken })
        ]
    ])('keeps what was found when the %s check fails unexpectedly', async (id, status, breaks) => {
        const { ctx } = await setup()

        ctx.crypto = { ...ctx.crypto }
        breaks(ctx)
        const checks =
            id === 'settings'
                ? ((await googleChat.test?.(ctx)) ?? [])
                : await (googleChat.create(ctx).notifier as Required<Notifier>).health([
                      { mode: 'app', address: 'spaces/AAAA' }
                  ])

        expect(checks.find((check) => check.id === id)).toMatchObject({
            status,
            message: expect.stringContaining(unexpected)
        })
        // What else there is to check is still checked.
        expect(checks.length).toBeGreaterThan(1)
        expect(JSON.stringify(checks) + JSON.stringify(ctx.logs)).not.toContain('bound-secret')
        expect(ctx.logs).toContainEqual({
            level: 'warn',
            message: 'A connection check failed unexpectedly',
            fields: { check: id, errorName: 'TypeError' }
        })
    })

    it('does not mistake a word containing "iat" for a clock problem', async () => {
        const { chat, notifier } = await setup()

        chat.failNext('token', {
            status: 400,
            body: {
                error: 'invalid_grant',
                error_description: 'The key associated with this account was deleted.'
            }
        })
        await expect(
            notifier.post(
                { mode: 'app', address: 'spaces/AAAA' },
                notifier.render(readyCard(), { mode: 'app' })
            )
        ).rejects.toMatchObject({
            options: {
                hint: expect.stringContaining('new JSON key'),
                words: { id: 'google_chat.sign_in_refused' }
            }
        })
    })

    it('signs in with a base64 JSON key, and still notices it names another account', async () => {
        const secrets: Record<string, string> = {}
        const { chat, notifier } = await setup({ secrets })
        const message = notifier.render(readyCard(), { mode: 'app' })

        // Some secret stores take only base64: the key's own email is read through it.
        secrets.SERVICE_ACCOUNT_KEY = btoa(chat.serviceAccount.json)
        expect(await notifier.post({ mode: 'app', address: 'spaces/AAAA' }, message)).toEqual({
            name: 'spaces/AAAA/messages/m1'
        })

        const otherSecrets: Record<string, string> = {}
        const other = await setup({
            config: { clientEmail: 'old-sa@acme.iam.gserviceaccount.com' },
            secrets: otherSecrets
        })

        otherSecrets.SERVICE_ACCOUNT_KEY = btoa(other.chat.serviceAccount.json)
        await expect(
            other.notifier.post({ mode: 'app', address: 'spaces/AAAA' }, message)
        ).rejects.toMatchObject({
            message: expect.stringContaining('old-sa@acme.iam.gserviceaccount.com'),
            options: { hint: expect.stringContaining('Clear the client email') }
        })
    })

    it.each([
        ['an HTML page', '<html>proxy</html>'],
        ['null', 'null']
    ])('treats a posted message whose answer is %s as posted, with nowhere to update it', async (_, text) => {
        const { chat, notifier } = await setup()

        // A proxy answers in place of Chat: the post went through, the body is not Chat's.
        const server = chat.servers.find((candidate) => candidate.url.startsWith('https://chat'))
        const original = server?.fetch

        if (server && original) {
            server.fetch = async (request) =>
                request.method === 'POST' ? new Response(text, { status: 200 }) : original(request)
        }

        await expect(
            notifier.post(
                { mode: 'app', address: 'spaces/AAAA' },
                notifier.render(readyCard(), { mode: 'app' })
            )
        ).rejects.toMatchObject({
            code: 'unknown',
            options: { sentToProvider: 'yes', providerStatus: 200, retryable: false }
        })
    })

    it('tells to check the server clock when Google refuses the sign-in’s time', async () => {
        const { chat, notifier } = await setup()

        chat.failNext('token', {
            status: 400,
            body: {
                error: 'invalid_grant',
                error_description:
                    'Invalid JWT: Token must be a short-lived token (60 minutes) and in a reasonable timeframe.'
            }
        })
        await expect(
            notifier.post(
                { mode: 'app', address: 'spaces/AAAA' },
                notifier.render(readyCard(), { mode: 'app' })
            )
        ).rejects.toMatchObject({
            options: { hint: expect.stringContaining('NTP'), words: { id: 'google_chat.sign_in_clock' } }
        })
    })

    it('refuses a target that is not a space name before calling Chat', async () => {
        const { ctx, notifier } = await setup()
        const error = (await notifier
            .post(
                { mode: 'app', address: 'spaces/AAAA/../../v1/x' },
                notifier.render(readyCard(), { mode: 'app' })
            )
            .catch((caught) => caught)) as ConnectorError

        expect(error.code).toBe('invalid_request')
        expect(ctx.http.recorder.requests).toEqual([])
    })

    it.each(['app', 'webhook'] as const)(
        'reads nothing and sends nothing for an address written as a %s target, and does not quote it',
        async (mode) => {
            const { ctx, notifier } = await setup()
            const address = 'chat.googleapis.com/v1/spaces/AAAA/messages?key=k-31&token=t-31'

            const error = (await notifier
                .post({ mode, address }, notifier.render(readyCard(), { mode }))
                .catch((caught) => caught)) as ConnectorError

            expect(error).toMatchObject({ code: 'invalid_request', options: { sentToProvider: 'no' } })
            expect(error.message + error.options.hint).not.toMatch(/k-31|t-31/)
            expect(ctx.http.recorder.requests).toEqual([])
        }
    )

    it('explains a service account key Google refuses', async () => {
        const { chat, notifier } = await setup()

        chat.failNext('token', {
            status: 400,
            body: { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }
        })
        const error = (await notifier
            .post({ mode: 'app', address: 'spaces/AAAA' }, notifier.render(readyCard(), { mode: 'app' }))
            .catch((caught) => caught)) as ConnectorError

        expect(error).toMatchObject({
            code: 'auth_failed',
            message: `Google refused the sign-in of ${chat.serviceAccount.clientEmail}.`,
            options: { hint: expect.stringContaining('new JSON key') }
        })
    })
})

describe('webhook mode', () => {
    it('says by the rule it posts by what a webhook URL is', async () => {
        const chat = await fakeGoogleChat({ hookUrl: HOOK, now: createTestClock().now })
        const isAddress = googleChat.manifest.notifier?.webhookSecret?.isAddress
        const url = chat.webhookUrl('spaces/WEBH')

        expect(isAddress?.(url)).toBe(true)
        expect(isAddress?.(`  ${url}\n`)).toBe(true)
        for (const other of [
            '',
            'spaces/WEBH',
            url.replace('https:', 'http:'),
            url.replace('chat.googleapis.com', 'chat.googleapis.com.example.com'),
            url.replace(/&token=.*/, ''),
            `${url}#part`
        ]) {
            expect(isAddress?.(other)).toBe(false)
        }
    })

    it('posts through the incoming webhook without a token, with buttons as signed links', async () => {
        const clock = createTestClock()
        const chat = await fakeGoogleChat({ hookUrl: HOOK, now: clock.now })
        const ctx = createTestContext({
            clock,
            fakes: chat.servers,
            connection: { kind: 'google_chat', config: { signer: chat.addonSigner } },
            secrets: { WEBHOOK_RELEASES: chat.webhookUrl('spaces/WEBH') }
        })
        const notifier = googleChat.create(ctx).notifier as Required<Notifier>
        const message = notifier.render(readyCard(), {
            mode: 'webhook',
            signedLink: (payload) => `https://grant.example.com/l/${payload.op}`
        })
        const ref = await notifier.post({ mode: 'webhook', address: 'WEBHOOK_RELEASES' }, message)

        expect(ref).toEqual({ name: 'spaces/WEBH/messages/m1', via: 'webhook' })
        expect(chat.messages[0]?.body).not.toHaveProperty('text')
        expect(ctx.http.recorder.requests[0]?.headers).not.toHaveProperty('authorization')
        expect(JSON.stringify(chat.messages[0]?.body)).toContain('https://grant.example.com/l/run')
        expect(message.warnings.map((warning) => warning.code)).toContain('CARD-301')
        await expect(notifier.update(ref, message)).rejects.toMatchObject({ code: 'invalid_request' })
    })

    it('explains a card a webhook refuses as the card, not as the webhook', async () => {
        const clock = createTestClock()
        const chat = await fakeGoogleChat({ hookUrl: HOOK, now: clock.now })
        const ctx = createTestContext({
            clock,
            fakes: chat.servers,
            connection: { kind: 'google_chat', config: {} },
            secrets: { WEBHOOK_RELEASES: chat.webhookUrl('spaces/WEBH') }
        })
        const notifier = googleChat.create(ctx).notifier as Required<Notifier>

        chat.failNext('create', {
            status: 400,
            body: { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Invalid JSON payload' } }
        })
        await expect(
            notifier.post(
                { mode: 'webhook', address: 'WEBHOOK_RELEASES' },
                notifier.render(readyCard(), { mode: 'webhook' })
            )
        ).rejects.toMatchObject({ message: expect.stringContaining('as invalid') })
    })

    it('explains a refused webhook as the webhook, not as the app', async () => {
        const clock = createTestClock()
        const chat = await fakeGoogleChat({ hookUrl: HOOK, now: clock.now })
        const ctx = createTestContext({
            clock,
            fakes: chat.servers,
            connection: { kind: 'google_chat', config: {} },
            secrets: { WEBHOOK_RELEASES: chat.webhookUrl('spaces/WEBH') }
        })
        const notifier = googleChat.create(ctx).notifier as Required<Notifier>

        chat.failNext('create', {
            status: 404,
            body: { error: { code: 404, status: 'NOT_FOUND', message: 'Not found' } }
        })
        await expect(
            notifier.post(
                { mode: 'webhook', address: 'WEBHOOK_RELEASES' },
                notifier.render(readyCard(), { mode: 'webhook' })
            )
        ).rejects.toMatchObject({
            message: expect.stringContaining('incoming webhook for WEBHOOK_RELEASES'),
            options: { hint: expect.stringContaining('Webhooks') }
        })
    })

    it('refuses a secret that is not a Google Chat webhook URL, without sending it anywhere', async () => {
        const { ctx, notifier } = await setup({
            secrets: { WEBHOOK_RELEASES: 'https://evil.example/v1/spaces/A/messages?key=a&token=b' }
        })
        const error = (await notifier
            .post(
                { mode: 'webhook', address: 'WEBHOOK_RELEASES' },
                notifier.render(readyCard(), { mode: 'webhook' })
            )
            .catch((caught) => caught)) as ConnectorError

        expect(error).toMatchObject({
            code: 'invalid_request',
            options: { hint: expect.stringContaining('Webhooks') }
        })
        expect(error.message).not.toContain('evil.example')
        expect(ctx.http.recorder.requests).toEqual([])
    })
})

describe('a target that may not be written', () => {
    it.each([
        ['app', 'AbC-t-31', 'not a Google Chat space name'],
        ['app', 'WEBHOOK_t31', 'not a Google Chat space name'],
        ['webhook', 'AbC-t-31', 'not the name of a secret'],
        ['webhook', 'spaces/t31', 'not the name of a secret'],
        ['app', 'https://chat.googleapis.com/v1/spaces/A?key=t-31', 'a URL written as its target'],
        ['webhook', 'https://chat.googleapis.com/v1/spaces/A?key=t-31', 'a URL written as its target']
    ] as const)('posts nothing in %s mode to %s, and does not repeat it', async (mode, address, says) => {
        const { ctx, notifier } = await setup()

        const error = (await notifier
            .post({ mode, address }, notifier.render(readyCard(), { mode }))
            .catch((caught) => caught)) as ConnectorError

        expect(error).toMatchObject({ code: 'invalid_request', message: expect.stringContaining(says) })
        expect(JSON.stringify([error.message, error.options])).not.toContain('t31')
        expect(JSON.stringify([error.message, error.options])).not.toContain('t-31')
        expect(ctx.http.recorder.requests).toEqual([])
    })

    it.each([
        ['app', true],
        ['webhook', false]
    ] as const)(
        'tells a %s channel with a URL of a space only where it posts to one',
        async (mode, space) => {
            const { notifier } = await setup()
            const address = 'https://chat.googleapis.com/v1/spaces/A?key=t-31'

            const error = (await notifier
                .post({ mode, address }, notifier.render(readyCard(), { mode }))
                .catch((caught) => caught)) as ConnectorError
            const checks = await notifier.health([{ mode, address }])

            const advised = [error.options.hint, checks.at(-1)?.message]
            for (const sentence of advised) {
                expect(sentence).toContain('the name of the secret that holds')
                expect(sentence?.includes('spaces/AAAA')).toBe(space)
                expect(sentence?.includes('“Through an incoming webhook”')).toBe(space)
            }
        }
    )

    it('fails the health of each such target without asking about it or repeating it', async () => {
        const { ctx, notifier } = await setup()
        const url = encodeURIComponent('https://chat.googleapis.com/v1/spaces/A/messages?key=k-31')

        const checks = await notifier.health([
            { mode: 'webhook', address: 'AbC-t-31' },
            { mode: 'app', address: url },
            { mode: 'app', address: 'AbC-t-31' }
        ])

        expect(checks.slice(1).map((check) => [check.id, check.status])).toEqual([
            ['webhook:(unfit)', 'fail'],
            ['space:(url)', 'fail'],
            ['space:(unfit)', 'fail']
        ])
        expect(JSON.stringify(checks)).not.toMatch(/t-31|k-31/)
        expect(ctx.http.recorder.requests.map((request) => request.url).join()).not.toMatch(/t-31|k-31/)
    })
})

describe('a connection that only posts', () => {
    it('renders and posts cards without buttons in app mode with no inbound settings', async () => {
        const { chat, notifier } = await setup({ config: { signer: undefined } })

        expect(
            (await notifier.health([{ mode: 'app', address: 'spaces/AAAA' }])).find(
                (check) => check.id === 'registration'
            )
        ).toMatchObject({
            status: 'warn',
            message: expect.stringContaining('Buttons and replies will not work')
        })
        const noButtons = readyCard({ buttons: {} })

        await notifier.post(
            { mode: 'app', address: 'spaces/AAAA' },
            notifier.render(noButtons, { mode: 'app' })
        )

        expect(chat.messages).toHaveLength(1)
        // A card with buttons needs to know where presses go, and says what is missing.
        expect(() => notifier.render(readyCard(), { mode: 'app' })).toThrow(/no signer/)
    })
})

describe('a connection that only uses incoming webhooks', () => {
    it('posts and passes its health checks with no signer and no service account', async () => {
        const clock = createTestClock()
        const chat = await fakeGoogleChat({ hookUrl: HOOK, now: clock.now })
        const ctx = createTestContext({
            clock,
            fakes: chat.servers,
            connection: { kind: 'google_chat', config: {} },
            secrets: { WEBHOOK_RELEASES: chat.webhookUrl('spaces/WEBH') }
        })
        const notifier = googleChat.create(ctx).notifier as Required<Notifier>
        const target = { mode: 'webhook', address: 'WEBHOOK_RELEASES' } as const

        await notifier.post(target, notifier.render(readyCard(), { mode: 'webhook' }))

        expect(chat.messages).toHaveLength(1)
        expect(await notifier.health([target])).toEqual([
            {
                id: 'webhook:WEBHOOK_RELEASES',
                status: 'ok',
                message: 'The webhook URL is set.',
                words: { id: 'google_chat.check.webhook_set' }
            }
        ])
    })

    it('still checks webhooks when the service account cannot sign in', async () => {
        const { notifier } = await setup({
            secrets: { SERVICE_ACCOUNT_KEY: 'not a key', WEBHOOK_RELEASES: 'https://example.com/x' }
        })
        const checks = await notifier.health([
            { mode: 'app', address: 'spaces/AAAA' },
            { mode: 'webhook', address: 'WEBHOOK_RELEASES' }
        ])

        expect(checks.map((check) => [check.id, check.status])).toEqual([
            ['service_account', 'fail'],
            ['space:spaces/AAAA', 'fail'],
            ['webhook:WEBHOOK_RELEASES', 'fail']
        ])
    })
})

describe('direct messages', () => {
    it('posts in the user’s direct message when there is one', async () => {
        const { chat, notifier } = await setup()
        const message = notifier.render(readyCard(), { mode: 'app' })

        expect(await notifier.sendDm({ externalId: 'users/1001' }, message)).toEqual({
            name: 'spaces/DM1/messages/m1'
        })
        expect(await notifier.sendDm({ externalId: 'users/2002' }, message)).toBeUndefined()
        expect(chat.messages).toHaveLength(1)
    })

    it('logs a user with no direct message, and fails when the Chat app itself is missing', async () => {
        const { chat, ctx, notifier } = await setup()
        const message = notifier.render(readyCard(), { mode: 'app' })

        expect(await notifier.sendDm({ externalId: 'users/2002' }, message)).toBeUndefined()
        expect(ctx.logs).toEqual([
            expect.objectContaining({
                level: 'info',
                fields: expect.objectContaining({ user: 'users/2002' })
            })
        ])

        chat.failNext('dm', {
            status: 404,
            body: { error: { code: 404, status: 'NOT_FOUND', message: 'Chat app not found.' } }
        })
        await expect(notifier.sendDm({ externalId: 'users/1001' }, message)).rejects.toMatchObject({
            code: 'not_found'
        })
    })

    it('does not look up a user by email, which app authentication cannot do, and logs why', async () => {
        const { ctx, notifier } = await setup()

        expect(
            await notifier.sendDm(
                { externalId: 'alice@example.com' },
                notifier.render(readyCard(), { mode: 'app' })
            )
        ).toBeUndefined()
        expect(ctx.http.recorder.requests).toEqual([])
        expect(ctx.logs).toEqual([
            expect.objectContaining({ fields: expect.objectContaining({ user: 'alice@example.com' }) })
        ])
    })
})

describe('reply', () => {
    it('wraps every add-on answer in the DataActions envelope', async () => {
        const { notifier } = await setup()
        const replace = notifier.reply({ kind: 'replace_card', card: readyCard() }, context)
        const ephemeral = notifier.reply(
            { kind: 'ephemeral', text: 'You cannot deploy to production.' },
            context
        )

        expect(replace).toMatchObject({
            status: 200,
            body: {
                hostAppDataAction: {
                    chatDataAction: { updateMessageAction: { message: { cardsV2: expect.any(Array) } } }
                }
            }
        })
        // BH-05: only the person who pressed sees it.
        expect(ephemeral.body).toEqual({
            hostAppDataAction: {
                chatDataAction: {
                    createMessageAction: {
                        message: {
                            text: 'You cannot deploy to production.',
                            privateMessageViewer: { name: 'users/1001' }
                        }
                    }
                }
            }
        })
        expect(notifier.reply({ kind: 'ack' }, context).body).toEqual({})
    })

    it('only acknowledges when the event had no user id: text for one person never goes to the space', async () => {
        const { ctx, notifier } = await setup()
        const body = notifier.reply(
            { kind: 'ephemeral', text: 'You cannot deploy.' },
            { ...context, actor: { ...actor, externalId: '' } }
        ).body

        expect(body).toEqual({})
        // Not silently: the log says why the person saw nothing.
        expect(ctx.logs).toEqual([
            expect.objectContaining({ level: 'warn', message: expect.stringContaining('no user id') })
        ])
        expect(JSON.stringify(ctx.logs)).not.toContain('You cannot deploy.')
    })

    it('answers a plain Chat app without the envelope', async () => {
        const { notifier } = await setup({
            config: { signer: 'chat@system.gserviceaccount.com', audiences: ['123456789012'] }
        })

        expect(notifier.reply({ kind: 'replace_card', card: readyCard() }, context).body).toMatchObject({
            actionResponse: { type: 'UPDATE_MESSAGE' },
            cardsV2: expect.any(Array)
        })
        expect(notifier.reply({ kind: 'message', text: 'Ready.' }, context).body).toEqual({ text: 'Ready.' })
    })

    it('gives a reply’s link as a button, byte for byte, and neutralises only the words', async () => {
        const { notifier } = await setup()
        const url = 'https://grant.example.com/l/eyJh_bG*ci~O`iJ_IUzI1NiJ9'
        const body = notifier.reply(
            { kind: 'ephemeral', text: 'Confirm *this* in Grant', link: { label: 'Open Grant', url } },
            context
        ).body as {
            hostAppDataAction: { chatDataAction: { createMessageAction: { message: { text: string } } } }
        }
        const { message } = body.hostAppDataAction.chatDataAction.createMessageAction

        expect(message.text).toBe('Confirm \u2217this\u2217 in Grant')
        expect(linkIn(message)).toEqual({ label: 'Open Grant', url })
    })

    // A reply that carries a confirm link must reach only the person who pressed, in both registrations,
    // and must hold nothing else: no second message, card or text for the space.
    it.each([
        ['an add-on', {}],
        ['a plain Chat app', { signer: 'chat@system.gserviceaccount.com', audiences: ['123456789012'] }]
    ])('sends a link privately as %s', async (name, config) => {
        const { notifier } = await setup({ config })
        const url = 'https://grant.example.com/l/abc.def'
        const { body } = notifier.reply(
            { kind: 'ephemeral', text: 'Confirm in Grant.', link: { label: 'Confirm', url } },
            context
        )
        const button = { text: 'Confirm', onClick: { openLink: { url } } }
        const message = {
            text: 'Confirm in Grant.',
            cardsV2: [
                {
                    cardId: 'grant-link',
                    card: { sections: [{ widgets: [{ buttonList: { buttons: [button] } }] }] }
                }
            ],
            privateMessageViewer: { name: 'users/1001' }
        }

        expect(body).toEqual(
            name === 'an add-on'
                ? { hostAppDataAction: { chatDataAction: { createMessageAction: { message } } } }
                : message
        )
    })

    it('shows nothing hidden in a button’s label, and never an empty one', async () => {
        const { notifier } = await setup({
            config: { signer: 'chat@system.gserviceaccount.com', audiences: ['123456789012'] }
        })
        const url = 'https://grant.example.com/l/abc'
        const labelled = (label: string) =>
            linkIn(notifier.reply({ kind: 'message', text: 'Hi', link: { label, url } }, context).body)?.label

        expect(labelled('Con\u202Efirm\u200B\u0000')).toBe('Confirm')
        expect(labelled('\u200B\u202E\u2028 ')).toBe('Open Grant')
    })

    it('adds its own words to a reply in the reply’s language', async () => {
        const { notifier } = await setup({
            config: { signer: 'chat@system.gserviceaccount.com', audiences: ['123456789012'] }
        })
        for (const kind of ['message', 'ephemeral'] as const) {
            const replied = (url: string) =>
                notifier.reply(
                    { kind, text: 'ยืนยันใน Grant', locale: 'th', link: { label: '\u200B', url } },
                    context
                ).body

            expect(JSON.stringify(replied('javascript:alert(1)')), kind).toContain(
                'ยืนยันใน Grant  \\nไม่มีลิงก์ เพราะ GRANT_BASE_URL ไม่ใช่ที่อยู่แบบ https ให้ผู้ดูแลระบบ Grant แก้'
            )
            expect(JSON.stringify(replied('https://grant.example.com/l/abc')), kind).toContain('เปิด Grant')
        }
    })

    it('leaves out a reply link that is not a plain https URL, and says why there is none', async () => {
        const { ctx, notifier } = await setup({
            config: { signer: 'chat@system.gserviceaccount.com', audiences: ['123456789012'] }
        })
        const link = { label: 'x', url: 'javascript:alert(1)' }

        expect(notifier.reply({ kind: 'message', text: 'Confirm it in Grant.', link }, context).body).toEqual(
            {
                text: 'Confirm it in Grant.  \nThe link is missing because GRANT_BASE_URL is not an https address. A Grant administrator can correct it.'
            }
        )
        expect(ctx.logs).toEqual([expect.objectContaining({ level: 'warn' })])
    })

    it('keeps mentions and formatting in reply text from working', async () => {
        const { notifier } = await setup()
        const body = JSON.stringify(
            notifier.reply({ kind: 'message', text: 'Tag <users/all> *x*' }, context).body
        )

        expect(body).not.toContain('<users/all>')
        expect(body).not.toContain('*x*')
    })
})

describe('health', () => {
    it('checks sign-in, each space and each webhook secret', async () => {
        const { notifier } = await setup({ secrets: { WEBHOOK_RELEASES: 'https://example.com/x' } })
        const checks = await notifier.health([
            { mode: 'app', address: 'spaces/AAAA' },
            { mode: 'app', address: 'spaces/BBBB' },
            { mode: 'webhook', address: 'WEBHOOK_RELEASES' }
        ])

        expect(checks.map((check) => [check.id, check.status])).toEqual([
            ['service_account', 'ok'],
            ['space:spaces/AAAA', 'ok'],
            ['space:spaces/BBBB', 'fail'],
            ['webhook:WEBHOOK_RELEASES', 'fail']
        ])
        expect(checks[2]?.message).toContain('Apps & integrations')
        expect(checks[3]?.message).toContain('Webhooks')
    })

    it('signs in afresh, so a key revoked under a cached token shows as failing', async () => {
        const { chat, notifier } = await setup()

        await notifier.post(
            { mode: 'app', address: 'spaces/AAAA' },
            notifier.render(readyCard(), { mode: 'app' })
        )
        chat.failNext('token', {
            status: 400,
            body: { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }
        })

        expect((await notifier.health([{ mode: 'app', address: 'spaces/AAAA' }]))[0]).toMatchObject({
            id: 'service_account',
            status: 'fail'
        })
    })

    it('warns when the registration setting contradicts the signer: posting still works', async () => {
        const { notifier } = await setup({
            config: { registration: 'chat_app', audiences: ['123456789012'] }
        })
        const checks = await notifier.health([{ mode: 'app', address: 'spaces/AAAA' }])

        expect(checks.find((check) => check.id === 'registration')).toMatchObject({
            status: 'warn',
            message: expect.stringContaining('the registration says chat_app')
        })
    })

    it('fails with the fix when the key is missing its email', async () => {
        const clock = createTestClock()
        const holder = await fakeGoogleChat({ hookUrl: HOOK, now: clock.now })
        const { notifier } = await setup({
            secrets: { SERVICE_ACCOUNT_KEY: holder.serviceAccount.privateKeyPem }
        })
        const [check] = await notifier.health([])

        expect(check).toMatchObject({ id: 'service_account', status: 'fail' })
        expect(check?.message).toMatch(/JSON key/)
    })
})

describe('the old bot’s flow, end to end', () => {
    it('posts the ready card, takes the press, and replaces the card with the started one', async () => {
        const { chat, ctx, notifier } = await setup()
        const ref = await notifier.post(
            { mode: 'app', address: 'spaces/AAAA' },
            notifier.render(readyCard(), { mode: 'app' })
        )
        const posted = JSON.stringify(chat.messages[0]?.body)
        const parameters = Object.fromEntries(
            (
                JSON.parse(/"parameters":(\[[^\]]*\])/.exec(posted)?.[1] ?? '[]') as Array<{
                    key: string
                    value: string
                }>
            ).map(({ key, value }) => [key, value])
        )
        const instance = googleChat.create(
            createTestContext({
                clock: ctx.clock,
                fakes: chat.servers,
                connection: { config: { signer: chat.addonSigner } }
            })
        )
        const inbound = instance.inbound as NonNullable<typeof instance.inbound>
        const token = await chat.idToken({ email: chat.addonSigner, email_verified: true, aud: HOOK })
        const request = chat.request(chat.addonEvent('button', { parameters, message: ref.name }), token)
        const verified = await inbound.verify(request)
        const [event] = verified.ok ? await inbound.parse(request, verified) : []

        expect(event).toMatchObject({
            type: 'interaction.button',
            button: { op: 'run', releaseId: 'r1', actionId: 'deploy', environmentId: 'staging', rev: 7 },
            context: { messageRef: ref }
        })

        const started = renderCard(defaultCards('en')['run.started'], {
            ...input(),
            status: 'running',
            buttons: {}
        })
        const reply = notifier.reply({ kind: 'replace_card', card: started }, context)

        expect(JSON.stringify(reply.body)).toContain('Running')
    })
})
