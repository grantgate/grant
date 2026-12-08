// SPDX-License-Identifier: Apache-2.0
// Requests from Google Chat (.plan/11 §20.3–§20.4): the token is checked before the body is read
// (BH-18, PV-29), and the actor's email comes only from what Google verified (PV-14).

import type { ConnectorError, VerifyResult } from '@grantgate/connector-sdk'
import { CHAT_SYSTEM_SIGNER, createTestContext, fakeGoogleChat } from '@grantgate/connector-sdk/testing'
import { beforeEach, describe, expect, it } from 'vitest'
import { googleChat } from './index.ts'

const HOOK = 'https://grant.example.com/hooks/0193d1f2-0000-7000-8000-000000000001'
const BUTTON = { v: '1', op: 'run', releaseId: 'r1', actionId: 'deploy', environmentId: 'staging', rev: '7' }

async function setup(config: Record<string, unknown> = {}) {
    // The fake reads the context's clock, so tokens and checks agree on the time.
    let now = () => new Date()
    const chat = await fakeGoogleChat({ hookUrl: HOOK, now: () => now() })
    const ctx = createTestContext({
        fakes: chat.servers,
        connection: { kind: 'google_chat', config: { signer: chat.addonSigner, ...config } }
    })
    now = () => ctx.clock.now()
    const instance = googleChat.create(ctx)
    const inbound = instance.inbound as NonNullable<typeof instance.inbound>
    const addonToken = (claims: Record<string, unknown> = {}) =>
        chat.idToken({ email: chat.addonSigner, email_verified: true, aud: HOOK, ...claims })

    return { chat, ctx, inbound, addonToken }
}

const failed = (result: VerifyResult) => (result.ok ? 'ok' : result.reason)

describe('verify', () => {
    let s: Awaited<ReturnType<typeof setup>>

    beforeEach(async () => {
        s = await setup()
    })

    it('accepts an add-on request signed by Google for the add-on’s service agent', async () => {
        const request = s.chat.request(
            s.chat.addonEvent('button', { parameters: BUTTON }),
            await s.addonToken()
        )
        const result = await s.inbound.verify(request)

        expect(result).toEqual({ ok: true, deliveryId: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) })
    })

    const refusals: Array<[string, () => Promise<string | undefined>, string]> = [
        ['no token', async () => undefined, 'missing_signature'],
        ['a token that is not a JWT', async () => 'not-a-jwt', 'bad_signature'],
        [
            'a key Google never published, under a known kid',
            async () =>
                s.chat.idToken(
                    { email: s.chat.addonSigner, email_verified: true, aud: HOOK },
                    { key: 'rogue' }
                ),
            'bad_signature'
        ],
        [
            'an unknown kid',
            async () =>
                s.chat.idToken({ email: s.chat.addonSigner, email_verified: true, aud: HOOK }, { kid: 'zz' }),
            'unknown_key'
        ],
        ['another signer', async () => s.addonToken({ email: 'someone@example.com' }), 'wrong_signer'],
        ['an unverified signer email', async () => s.addonToken({ email_verified: false }), 'wrong_signer'],
        [
            'an issuer that is not Google',
            async () => s.addonToken({ iss: 'https://evil.example' }),
            'wrong_signer'
        ],
        [
            'another audience',
            async () => s.addonToken({ aud: 'https://evil.example/hook' }),
            'wrong_audience'
        ],
        [
            'an expired token',
            async () => s.addonToken({ exp: Math.floor(s.ctx.clock.now().getTime() / 1000) - 3600 }),
            'stale'
        ],
        [
            'HS256',
            async () =>
                s.chat.idToken(
                    { email: s.chat.addonSigner, email_verified: true, aud: HOOK },
                    { alg: 'HS256' }
                ),
            'bad_signature'
        ]
    ]

    it.each(refusals)('refuses %s', async (_, token, reason) => {
        const value = await token()

        expect(failed(await s.inbound.verify(s.chat.request({}, value)))).toBe(reason)
    })

    it('logs what to fix, never the token', async () => {
        const token = await s.addonToken({ aud: 'https://old.example/chat' })

        await s.inbound.verify(s.chat.request({}, token))

        expect(s.ctx.logs).toEqual([
            expect.objectContaining({
                level: 'warn',
                fields: expect.objectContaining({
                    reason: 'wrong_audience',
                    aud: 'https://old.example/chat',
                    kid: 'g1'
                })
            })
        ])
        expect(JSON.stringify(s.ctx.logs)).not.toContain(token)
    })

    it('checks the token before the body, which may be anything', async () => {
        const request = {
            ...s.chat.request({}, await s.addonToken()),
            rawBody: new TextEncoder().encode('{not json')
        }

        expect(failed(await s.inbound.verify(request))).toBe('ok')
    })

    it('gives a retried delivery the same id', async () => {
        const body = s.chat.addonEvent('button', { parameters: BUTTON })
        const first = await s.inbound.verify(s.chat.request(body, await s.addonToken()))
        const again = await s.inbound.verify(s.chat.request(body, await s.addonToken({ iat: 1 })))

        expect(first).toEqual(again)
    })

    it('caches Google’s keys, and refetches for a new kid at most every 5 minutes', async () => {
        await s.inbound.verify(s.chat.request({}, await s.addonToken()))
        await s.inbound.verify(s.chat.request({}, await s.addonToken()))
        expect(s.chat.counts.jwks).toBe(1)

        const unknown = await s.chat.idToken(
            { email: s.chat.addonSigner, email_verified: true, aud: HOOK },
            { kid: 'new' }
        )

        await s.inbound.verify(s.chat.request({}, unknown))
        expect(s.chat.counts.jwks).toBe(1)

        s.ctx.clock.advance(5 * 60_000)
        await s.inbound.verify(s.chat.request({}, unknown))
        expect(s.chat.counts.jwks).toBe(2)
    })
})

describe('verify for a plain Chat app', () => {
    it('accepts Google’s ID token for chat@system with the endpoint as audience', async () => {
        const s = await setup({ signer: CHAT_SYSTEM_SIGNER })
        const token = await s.chat.idToken({ email: CHAT_SYSTEM_SIGNER, email_verified: true, aud: HOOK })

        expect(failed(await s.inbound.verify(s.chat.request({}, token)))).toBe('ok')
    })

    it('accepts the self-signed JWT with the project number as audience, only with the system account’s key', async () => {
        const s = await setup({ signer: CHAT_SYSTEM_SIGNER, audiences: [HOOK, '123456789012'] })

        expect(failed(await s.inbound.verify(s.chat.request({}, await s.chat.systemToken())))).toBe('ok')
        // Google's OIDC key is not the system account's, even under a kid the system set has.
        expect(
            failed(
                await s.inbound.verify(
                    s.chat.request({}, await s.chat.systemToken({}, { key: 'google', kid: 'c1' }))
                )
            )
        ).toBe('bad_signature')
    })
})

describe('parse', () => {
    const parse = async (s: Awaited<ReturnType<typeof setup>>, body: unknown) => {
        const request = s.chat.request(body, await s.addonToken())
        const verified = await s.inbound.verify(request)

        if (!verified.ok) {
            throw new Error(`not verified: ${verified.reason}`)
        }

        return s.inbound.parse(request, verified)
    }

    it('turns an add-on button press into the canonical payload, with the email from the user’s ID token', async () => {
        const s = await setup()
        const userIdToken = await s.chat.idToken({
            email: 'Alice@Example.com',
            email_verified: true,
            aud: 'client-id'
        })

        const [event] = await parse(s, s.chat.addonEvent('button', { parameters: BUTTON, userIdToken }))

        expect(event).toEqual({
            type: 'interaction.button',
            deliveryId: expect.any(String),
            button: { op: 'run', releaseId: 'r1', actionId: 'deploy', environmentId: 'staging', rev: 7 },
            context: {
                actor: {
                    provider: 'google_chat',
                    externalId: 'users/1001',
                    displayName: 'Alice',
                    email: 'alice@example.com',
                    emailVerified: true
                },
                channel: 'spaces/AAAA',
                messageRef: { name: 'spaces/AAAA/messages/m1' }
            }
        })
    })

    it('does not take the email from an add-on event’s body, nor from a user token that fails', async () => {
        const s = await setup()
        const forged = await s.chat.idToken(
            { email: 'boss@example.com', email_verified: true },
            { key: 'rogue' }
        )
        const unverified = await s.chat.idToken({ email: 'boss@example.com', email_verified: false })

        for (const body of [
            s.chat.addonEvent('button', { parameters: BUTTON }),
            s.chat.addonEvent('button', { parameters: BUTTON, userIdToken: forged }),
            s.chat.addonEvent('button', { parameters: BUTTON, userIdToken: unverified })
        ]) {
            const [event] = await parse(s, body)

            expect(event?.type === 'interaction.button' && event.context.actor).toEqual(
                expect.objectContaining({ emailVerified: false })
            )
            expect(JSON.stringify(event)).not.toContain('example.com')
        }
    })

    it('reads a plain Chat app press from its parameter list', async () => {
        const s = await setup()

        const [event] = await parse(s, s.chat.chatAppEvent('CARD_CLICKED', { parameters: BUTTON }))

        expect(event).toMatchObject({
            type: 'interaction.button',
            button: { op: 'run', rev: 7 },
            context: { actor: { email: 'alice@example.com', emailVerified: true } }
        })
    })

    it('turns mentions, commands and joining a space into messages for the readiness report (BH-15)', async () => {
        const s = await setup()

        const kinds = [
            [s.chat.addonEvent('message', { text: ' status' }), 'mention', 'status'],
            [s.chat.addonEvent('command'), 'command', '/status'],
            [s.chat.addonEvent('added'), 'added', ''],
            [s.chat.chatAppEvent('MESSAGE'), 'mention', 'status'],
            [s.chat.chatAppEvent('ADDED_TO_SPACE'), 'added', '']
        ] as const

        for (const [body, trigger, text] of kinds) {
            expect(await parse(s, body)).toEqual([
                expect.objectContaining({ type: 'interaction.message', trigger, text })
            ])
        }

        expect(await parse(s, s.chat.chatAppEvent('REMOVED_FROM_SPACE'))).toEqual([])
    })

    it.each([
        ['an unknown op', { ...BUTTON, op: 'deploy' }],
        ['no version', { op: 'run', rev: '1' }],
        ['a revision that is not a number', { ...BUTTON, rev: '1e3' }],
        ['an empty id', { ...BUTTON, releaseId: '' }]
    ])('refuses a button with %s, saying what to do', async (_, parameters) => {
        const s = await setup()

        const error = await parse(s, s.chat.addonEvent('button', { parameters })).catch(
            (caught: ConnectorError) => caught
        )

        expect(error).toMatchObject({
            code: 'invalid_request',
            options: { hint: expect.stringContaining('Grant') }
        })
    })
})
