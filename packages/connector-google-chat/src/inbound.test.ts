// SPDX-License-Identifier: Apache-2.0
// Requests from Google Chat (.plan/11 §20.3–§20.4): the token is checked before the body is read
// (BH-18, PV-29), and the actor's email comes only from what Google verified (PV-14).

import { ConnectorError, type SafeFetch, type VerifyResult } from '@grantgate/connector-sdk'
import {
    CHAT_SYSTEM_SIGNER,
    createTestClock,
    createTestContext,
    fakeGoogleChat
} from '@grantgate/connector-sdk/testing'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { googleChat } from './index.ts'

const HOOK = 'https://grant.example.com/hooks/0193d1f2-0000-7000-8000-000000000001'
const BUTTON = { v: '1', op: 'run', releaseId: 'r1', actionId: 'deploy', environmentId: 'staging', rev: '7' }

async function setup(config: Record<string, unknown> = {}) {
    // One clock for the fake and the context, so tokens and checks agree on the time.
    const clock = createTestClock()
    const chat = await fakeGoogleChat({ hookUrl: HOOK, now: clock.now })
    const ctx = createTestContext({
        clock,
        fakes: chat.servers,
        connection: { kind: 'google_chat', config: { signer: chat.addonSigner, ...config } }
    })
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

        expect(result).toEqual({
            ok: true,
            deliveryId: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
            credentialId: expect.stringMatching(/^sha256:[0-9a-f]{64}$/)
        })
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

    it.each(refusals)('refuses %s, without reading the body (PV-29)', async (_, token, reason) => {
        const body = vi.fn(async () => new Uint8Array())
        const request = { ...s.chat.request({}, await token()), body }

        expect(failed(await s.inbound.verify(request))).toBe(reason)
        expect(body).not.toHaveBeenCalled()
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
            body: async () => new TextEncoder().encode('{not json')
        }

        expect(failed(await s.inbound.verify(request))).toBe('ok')
    })

    // The route reads the body under a size limit: what it refuses must reach the route, not become a 401.
    it('lets through the error of a body that cannot be read', async () => {
        const tooLarge = new Error('too large')
        const request = {
            ...s.chat.request({}, await s.addonToken()),
            body: async () => {
                throw tooLarge
            }
        }

        await expect(s.inbound.verify(request)).rejects.toBe(tooLarge)
    })

    it('gives a retried delivery the same id, even with new tokens in the body', async () => {
        const deliveryOf = async (body: unknown, token: string) => {
            const result = await s.inbound.verify(s.chat.request(body, token))

            return result.ok ? result.deliveryId : result.reason
        }
        const press = (userIdToken: string) =>
            s.chat.addonEvent('button', { parameters: BUTTON, userIdToken })
        const first = await deliveryOf(
            press(await s.chat.idToken({ sub: '1001', n: 1 })),
            await s.addonToken()
        )
        const again = await deliveryOf(
            press(await s.chat.idToken({ sub: '1001', n: 2 })),
            await s.addonToken({ iat: 1 })
        )
        const other = await deliveryOf(
            s.chat.addonEvent('button', { parameters: { ...BUTTON, op: 'request' } }),
            await s.addonToken()
        )

        expect(first).toBe(again)
        expect(other).not.toBe(first)
    })

    it('names the bearer credential, so core can refuse a second use of it', async () => {
        const token = await s.addonToken()
        const first = await s.inbound.verify(s.chat.request({}, token))
        const second = await s.inbound.verify(s.chat.request({}, await s.addonToken({ iat: 2 })))

        expect(first.ok && first.credentialId).toMatch(/^sha256:/)
        expect(first.ok && second.ok && first.credentialId !== second.credentialId).toBe(true)
        expect(JSON.stringify(first)).not.toContain(token)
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

describe('verify on a connection that is not set up', () => {
    it('answers missing_secret, as a promise, and logs the fix', async () => {
        const clock = createTestClock()
        const chat = await fakeGoogleChat({ hookUrl: HOOK, now: clock.now })
        const ctx = createTestContext({
            clock,
            fakes: chat.servers,
            connection: { kind: 'google_chat', config: {} }
        })
        const inbound = googleChat.create(ctx).inbound as NonNullable<
            ReturnType<typeof googleChat.create>['inbound']
        >
        const pending = inbound.verify(chat.request({}, 'token'))

        expect(pending).toBeInstanceOf(Promise)
        expect(await pending).toEqual({ ok: false, reason: 'missing_secret' })
        expect(ctx.logs).toEqual([
            expect.objectContaining({
                fields: expect.objectContaining({ hint: expect.stringContaining('Service Account Email') })
            })
        ])
    })
})

describe('verify when Google’s keys cannot be loaded', () => {
    it('answers unavailable, not a bad signature, so Chat may retry', async () => {
        const s = await setup()

        s.chat.failNext('jwks', { status: 503 })

        expect(failed(await s.inbound.verify(s.chat.request({}, await s.addonToken())))).toBe('unavailable')
        // The failure is remembered briefly: requests do not make Grant call Google each time.
        expect(failed(await s.inbound.verify(s.chat.request({}, await s.addonToken())))).toBe('unavailable')
        expect(s.chat.counts.jwks).toBe(1)

        s.ctx.clock.advance(30_000)
        expect(failed(await s.inbound.verify(s.chat.request({}, await s.addonToken())))).toBe('ok')
        expect(s.chat.counts.jwks).toBe(2)
    })

    it('shares one fetch of the keys between requests that arrive together', async () => {
        const s = await setup()
        const tokens = await Promise.all([s.addonToken(), s.addonToken(), s.addonToken()])

        await Promise.all(tokens.map((token) => s.inbound.verify(s.chat.request({}, token))))

        expect(s.chat.counts.jwks).toBe(1)
    })
})

describe('verify when the key fetch is cut short or odd', () => {
    /** Google's key server, with its answers replaced by `answer` until it returns undefined. */
    const intercept = (
        s: Awaited<ReturnType<typeof setup>>,
        answer: (original: () => Promise<Response>) => Promise<Response>
    ) => {
        const server = s.chat.servers.find((candidate) => candidate.url === 'https://www.googleapis.com/')

        if (server) {
            const original = server.fetch.bind(server)

            server.fetch = (request) => answer(() => original(request))
        }
    }

    /** The connector bound to `ctx` with its own signal, as the server gives each request one. */
    const inboundWith = (s: Awaited<ReturnType<typeof setup>>, signal: AbortSignal) =>
        googleChat.create({ ...s.ctx, signal }).inbound as NonNullable<
            ReturnType<typeof googleChat.create>['inbound']
        >

    it.each([
        ['cancelled', 'cancelled'],
        ['its deadline, which SafeFetch reports as a timeout', 'timeout']
    ] as const)(
        'does not remember a fetch stopped by the caller (%s) as Google being down',
        async (_, code) => {
            const s = await setup()
            const caller = new AbortController()
            let first = true

            intercept(s, async (original) => {
                if (first) {
                    first = false
                    caller.abort()
                    throw new ConnectorError(code, 'Stopped.', {
                        retryable: false,
                        sentToProvider: 'unknown'
                    })
                }

                return original()
            })

            expect(
                failed(await inboundWith(s, caller.signal).verify(s.chat.request({}, await s.addonToken())))
            ).toBe('unavailable')
            expect(s.ctx.logs.at(-1)).toMatchObject({
                message: expect.stringContaining('cancelled'),
                fields: { code }
            })
            expect(failed(await s.inbound.verify(s.chat.request({}, await s.addonToken())))).toBe('ok')
        }
    )

    it('fetches again for a request that joined a fetch its starter’s deadline stopped', async () => {
        const s = await setup()
        const starter = new AbortController()
        let first = true

        intercept(s, async (original) => {
            if (first) {
                first = false
                await new Promise((resolve) => setTimeout(resolve, 5))
                starter.abort()
                throw new ConnectorError('timeout', 'Stopped.', {
                    retryable: true,
                    sentToProvider: 'unknown'
                })
            }

            return original()
        })

        const [started, joined] = await Promise.all([
            inboundWith(s, starter.signal).verify(s.chat.request({}, await s.addonToken())),
            s.inbound.verify(s.chat.request({}, await s.addonToken({ iat: 1 })))
        ])

        expect(failed(started)).toBe('unavailable')
        expect(failed(joined)).toBe('ok')
    })

    // A hook request has 10 s; a fetch cut off by that says nothing of Google, so it must end sooner.
    it('gives up on keys that never come soon enough to remember it', async () => {
        const s = await setup()
        let asked = () => {}
        const fetching = new Promise<void>((resolve) => {
            asked = resolve
        })
        /** Ends as SafeFetch ends a request: by its own time, or by the caller's. */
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

                    setTimeout(end, init?.timeoutMs ?? 15_000)
                    init?.signal?.addEventListener('abort', end)
                    asked()
                })
        )
        const token = await s.addonToken()
        const request = (signal: AbortSignal) => {
            const inbound = googleChat.create({ ...s.ctx, http: hanging, signal }).inbound

            return (inbound as NonNullable<typeof inbound>).verify(s.chat.request({}, token))
        }
        vi.useFakeTimers({ toFake: ['setTimeout'] })

        try {
            const hook = new AbortController()

            setTimeout(() => hook.abort(), 10_000)
            const first = request(hook.signal)

            // The fetch sets its own timer, which must exist before the clock moves.
            await fetching
            await vi.advanceTimersByTimeAsync(10_000)
            expect(failed(await first)).toBe('unavailable')
            // No time passes: Google is not asked again.
            expect(failed(await request(new AbortController().signal))).toBe('unavailable')
            expect(hanging).toHaveBeenCalledTimes(1)
        } finally {
            vi.useRealTimers()
        }
    })

    it('remembers a real outage, and logs it with its code', async () => {
        const s = await setup()

        intercept(s, async () => {
            throw new ConnectorError('egress_blocked', 'Blocked.', { retryable: false, sentToProvider: 'no' })
        })

        expect(failed(await s.inbound.verify(s.chat.request({}, await s.addonToken())))).toBe('unavailable')
        expect(s.ctx.logs.at(-1)).toMatchObject({
            message: expect.stringContaining('could not be loaded'),
            fields: { code: 'egress_blocked' }
        })
        expect(failed(await s.inbound.verify(s.chat.request({}, await s.addonToken())))).toBe('unavailable')
        expect(s.chat.counts.jwks).toBe(0)
    })

    it('treats a key set with no usable key as a failed load, not as keys to refuse with', async () => {
        const s = await setup()
        let calls = 0

        intercept(s, async (original) => {
            calls++
            return calls === 1 ? new Response(JSON.stringify({ keys: [] }), { status: 200 }) : original()
        })

        expect(failed(await s.inbound.verify(s.chat.request({}, await s.addonToken())))).toBe('unavailable')
        s.ctx.clock.advance(30_000)
        expect(failed(await s.inbound.verify(s.chat.request({}, await s.addonToken())))).toBe('ok')
    })

    it('skips keys that are not RSA signing keys, even under the right kid', async () => {
        const s = await setup()

        intercept(s, async (original) => {
            const { keys } = (await (await original()).json()) as { keys: Array<Record<string, unknown>> }
            const kid = keys[0]?.kid

            return new Response(
                JSON.stringify({
                    keys: [
                        { kty: 'EC', kid },
                        { ...keys[0], use: 'enc' },
                        { ...keys[0], alg: 'RS512' },
                        ...keys
                    ]
                }),
                { status: 200 }
            )
        })

        expect(failed(await s.inbound.verify(s.chat.request({}, await s.addonToken())))).toBe('ok')
    })

    it('lets a bug surface instead of reporting Google as unavailable', async () => {
        const s = await setup()

        intercept(s, async () => {
            throw new TypeError('a bug, not an outage')
        })

        await expect(s.inbound.verify(s.chat.request({}, await s.addonToken()))).rejects.toThrow(TypeError)
    })

    it('keeps only usable keys, so a null in the set does not break every request', async () => {
        const s = await setup()

        intercept(s, async (original) => {
            const { keys } = (await (await original()).json()) as { keys: unknown[] }

            return new Response(JSON.stringify({ keys: [null, 'x', { kty: 'RSA' }, ...keys] }), {
                status: 200
            })
        })

        expect(failed(await s.inbound.verify(s.chat.request({}, await s.addonToken())))).toBe('ok')
        expect(failed(await s.inbound.verify(s.chat.request({}, await s.addonToken())))).toBe('ok')
    })
})

describe('verify for a plain Chat app', () => {
    it('refuses Google’s ID token for chat@system: any project’s app pointed at the URL gets one (D-11.26)', async () => {
        const s = await setup({ signer: CHAT_SYSTEM_SIGNER, audiences: ['123456789012'] })
        const token = await s.chat.idToken({ email: CHAT_SYSTEM_SIGNER, email_verified: true, aud: HOOK })

        expect(failed(await s.inbound.verify(s.chat.request({}, token)))).not.toBe('ok')
        // Even signed with the system account's key, a token that is not its own JWT is refused.
        const google = await s.chat.idToken(
            { email: CHAT_SYSTEM_SIGNER, email_verified: true, aud: '123456789012' },
            { key: 'chat', kid: 'c1' }
        )

        expect(failed(await s.inbound.verify(s.chat.request({}, google)))).toBe('wrong_signer')
        expect(
            failed(await s.inbound.verify(s.chat.request({}, await s.chat.systemToken({ aud: '999' }))))
        ).toBe('wrong_audience')
    })

    it('accepts the self-signed JWT with the project number as audience, only with the system account’s key', async () => {
        const s = await setup({ signer: CHAT_SYSTEM_SIGNER, audiences: ['123456789012'] })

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
    /** The request Chat would send to this connection: the token matches its signer. */
    const parse = async (s: Awaited<ReturnType<typeof setup>>, body: unknown) => {
        const signer = (s.ctx.connection.config as { signer: string }).signer
        const token = signer === CHAT_SYSTEM_SIGNER ? await s.chat.systemToken() : await s.addonToken()
        const request = s.chat.request(body, token)
        const verified = await s.inbound.verify(request)

        if (!verified.ok) {
            throw new Error(`not verified: ${verified.reason}`)
        }

        return s.inbound.parse(request, verified)
    }
    const actorOf = (events: Awaited<ReturnType<typeof parse>>) => {
        const [event] = events

        return event && 'context' in event ? event.context.actor : undefined
    }
    const plainApp = () => setup({ signer: CHAT_SYSTEM_SIGNER, audiences: ['123456789012'] })
    const ADDON_CLIENT = '1234-addon.apps.googleusercontent.com'
    const userToken = (s: Awaited<ReturnType<typeof setup>>, claims: Record<string, unknown> = {}) =>
        s.chat.idToken({
            email: 'Alice@Example.com',
            email_verified: true,
            aud: ADDON_CLIENT,
            sub: '1001',
            ...claims
        })

    it('turns an add-on button press into the canonical payload, with the email from the user’s ID token (PV-14)', async () => {
        const s = await setup({ userTokenAudiences: [ADDON_CLIENT] })
        const userIdToken = await userToken(s)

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
                    emailVerified: true,
                    identityProven: true
                },
                channel: 'spaces/AAAA',
                messageRef: { name: 'spaces/AAAA/messages/m1' },
                // A bearer token does not sign the body (D-11.27).
                requestSigned: false
            }
        })
    })

    it('keeps the release revision a button was made for', async () => {
        const s = await setup()
        const [event] = await parse(
            s,
            s.chat.addonEvent('button', { parameters: { ...BUTTON, releaseRevision: '3' } })
        )

        expect(event).toMatchObject({ button: { releaseId: 'r1', releaseRevision: 3, rev: 7 } })
    })

    it('takes no email from an add-on event’s body, nor from a user token that fails (PV-14)', async () => {
        const s = await setup({ userTokenAudiences: [ADDON_CLIENT] })
        const tokens = {
            forged: await s.chat.idToken(
                { email: 'boss@example.com', email_verified: true, aud: ADDON_CLIENT, sub: '1001' },
                { key: 'rogue' }
            ),
            unverified: await userToken(s, { email: 'boss@example.com', email_verified: false }),
            'another app’s token': await userToken(s, {
                email: 'boss@example.com',
                aud: 'other-app.apps.googleusercontent.com'
            }),
            'another user’s token': await userToken(s, { email: 'boss@example.com', sub: '2002' })
        }

        expect(actorOf(await parse(s, s.chat.addonEvent('button', { parameters: BUTTON })))).toMatchObject({
            emailVerified: false,
            identityHint: expect.stringContaining('read the user’s email'),
            identityHintKind: 'noEmail'
        })

        for (const [name, userIdToken] of Object.entries(tokens)) {
            const events = await parse(s, s.chat.addonEvent('button', { parameters: BUTTON, userIdToken }))

            expect({ name, actor: actorOf(events) }).toEqual({
                name,
                actor: expect.objectContaining({ emailVerified: false, identityProven: false })
            })
            expect(JSON.stringify(events)).not.toContain('example.com')
            // No setting would cure these: Google is not the authority for the address of any of them.
            expect(actorOf(events)?.identityHint, name).toBeUndefined()
        }
    })

    it('takes no email from a user token until its audience is allowed, and warns of adding it from the log', async () => {
        const s = await setup()
        const userIdToken = await userToken(s, { hd: 'example.com' })
        const events = await parse(s, s.chat.addonEvent('button', { parameters: BUTTON, userIdToken }))

        expect(actorOf(events)).toMatchObject({
            emailVerified: false,
            identityProven: false,
            identityHint: expect.stringContaining('User token audiences'),
            identityHintKind: 'audienceNotAllowed'
        })
        expect(s.ctx.logs).toEqual([
            expect.objectContaining({
                fields: expect.objectContaining({
                    reason: 'audience not allowed',
                    aud: ADDON_CLIENT,
                    hint: expect.stringContaining('Never add an aud that differs')
                })
            })
        ])
    })

    it.each<[string, Record<string, unknown>, string | undefined]>([
        ['a token without an address', { email: undefined, email_verified: undefined }, 'no email address'],
        ['an address Google did not check', { email_verified: false }, undefined],
        // Allowing the audience would change nothing: Google is not the authority for the address.
        ['an address of another domain', {}, undefined],
        ['a gmail.com address', { email: 'alice@gmail.com' }, 'User token audiences'],
        ['a Workspace address', { hd: 'example.com' }, 'User token audiences']
    ])('hints at what an admin checks only where that could help: %s', async (_, claims, hinted) => {
        const s = await setup()
        const userIdToken = await userToken(s, claims)
        const events = await parse(s, s.chat.addonEvent('button', { parameters: BUTTON, userIdToken }))

        expect(actorOf(events)?.identityHint).toEqual(
            hinted === undefined ? undefined : expect.stringContaining(hinted)
        )
    })

    it('logs no advice to allow an audience for an address Google does not vouch for', async () => {
        const s = await setup()
        const userIdToken = await userToken(s)

        await parse(s, s.chat.addonEvent('button', { parameters: BUTTON, userIdToken }))

        expect(s.ctx.logs).toEqual([
            expect.objectContaining({
                fields: expect.objectContaining({
                    reason: 'audience not allowed',
                    hint: expect.stringContaining('does not vouch for')
                })
            })
        ])
        expect(JSON.stringify(s.ctx.logs)).not.toContain('Never add')
        expect(JSON.stringify(s.ctx.logs).toLowerCase()).not.toContain('example.com')
    })

    it('keeps a press when the user token cannot be checked, from an actor with no email', async () => {
        const s = await setup({ userTokenAudiences: [ADDON_CLIENT] })

        await s.inbound.verify(s.chat.request({}, await s.addonToken()))
        s.ctx.clock.advance(5 * 60_000)
        s.chat.failNext('jwks', { status: 503 })

        const userIdToken = await s.chat.idToken(
            { email: 'alice@example.com', email_verified: true, aud: ADDON_CLIENT, sub: '1001' },
            { kid: 'new' }
        )
        const events = await parse(s, s.chat.addonEvent('button', { parameters: BUTTON, userIdToken }))

        expect(events).toEqual([expect.objectContaining({ type: 'interaction.button' })])
        expect(actorOf(events)).toMatchObject({
            emailVerified: false,
            identityProven: false,
            identityUnavailable: true
        })
    })

    it('answers kinds it does not handle with no event, before looking at the user', async () => {
        const addon = await setup()
        const plain = await plainApp()
        const removed = { ...addon.chat.addonEvent('added'), chat: { user: {}, removedFromSpacePayload: {} } }

        expect(await parse(addon, removed)).toEqual([])
        expect(await parse(plain, { ...plain.chat.chatAppEvent('REMOVED_FROM_SPACE'), user: {} })).toEqual([])
    })

    it('refuses an event that does not say which user sent it, rather than share an empty id', async () => {
        const addon = await setup()
        const plain = await plainApp()

        for (const [s, body] of [
            [addon, addon.chat.addonEvent('button', { parameters: BUTTON, user: { name: '' } })],
            [addon, addon.chat.addonEvent('added', { user: { name: 'spaces/AAAA' } })],
            [plain, plain.chat.chatAppEvent('CARD_CLICKED', { parameters: BUTTON, user: { name: '' } })]
        ] as const) {
            await expect(parse(s, body)).rejects.toMatchObject({ code: 'invalid_request' })
        }
    })

    it('refuses a body in the other registration’s shape, so it cannot pick how the actor is trusted', async () => {
        const addon = await setup({ userTokenAudiences: [ADDON_CLIENT] })
        const plain = await plainApp()
        const forged = addon.chat.chatAppEvent('CARD_CLICKED', {
            parameters: BUTTON,
            user: { name: 'users/1', email: 'admin@example.com' }
        })

        await expect(parse(addon, forged)).rejects.toMatchObject({
            code: 'invalid_request',
            options: { hint: expect.stringContaining('Service Account Email') }
        })
        await expect(
            parse(plain, plain.chat.addonEvent('button', { parameters: BUTTON }))
        ).rejects.toMatchObject({
            code: 'invalid_request'
        })
        // Both shapes at once: still not the plain app's event.
        await expect(
            parse(plain, {
                ...plain.chat.addonEvent('button', { parameters: BUTTON }),
                type: 'CARD_CLICKED',
                common: { parameters: BUTTON }
            })
        ).rejects.toMatchObject({ code: 'invalid_request' })
    })

    it('reads a plain Chat app press from its parameter list, never trusting the body’s email', async () => {
        const s = await plainApp()
        const [event] = await parse(s, s.chat.chatAppEvent('CARD_CLICKED', { parameters: BUTTON }))

        expect(event).toMatchObject({
            type: 'interaction.button',
            button: { op: 'run', rev: 7 },
            context: { actor: { externalId: 'users/1001', emailVerified: false, identityProven: false } }
        })
        expect(JSON.stringify(event)).not.toContain('alice@example.com')
        expect(
            actorOf(
                await parse(
                    s,
                    s.chat.chatAppEvent('CARD_CLICKED', {
                        parameters: BUTTON,
                        user: { name: 'users/1', email: '' }
                    })
                )
            )
        ).toEqual({
            provider: 'google_chat',
            externalId: 'users/1',
            emailVerified: false,
            identityProven: false
        })
    })

    it('turns mentions, commands, direct messages and joining a space into messages (BH-15)', async () => {
        const addon = await setup()
        const plain = await plainApp()
        const direct = (body: Record<string, unknown>, path: 'addon' | 'plain') => {
            if (path === 'plain') {
                return { ...body, space: { name: 'spaces/DM1', type: 'DM' } }
            }

            const chat = body.chat as { messagePayload: { space: unknown } }

            return {
                ...body,
                chat: {
                    ...chat,
                    messagePayload: {
                        ...chat.messagePayload,
                        space: { name: 'spaces/DM1', spaceType: 'DIRECT_MESSAGE', singleUserBotDm: true }
                    }
                }
            }
        }
        const slash = (body: Record<string, unknown>) => ({
            ...body,
            message: { ...(body.message as object), slashCommand: { commandId: '1' }, argumentText: '' }
        })
        const cases = [
            [addon, addon.chat.addonEvent('message', { text: ' status' }), 'mention', 'status'],
            [
                addon,
                direct(addon.chat.addonEvent('message', { text: 'status' }), 'addon'),
                'direct',
                'status'
            ],
            [addon, addon.chat.addonEvent('command'), 'command', '/status'],
            [addon, addon.chat.addonEvent('added'), 'added', ''],
            [plain, plain.chat.chatAppEvent('MESSAGE'), 'mention', 'status'],
            [plain, direct(plain.chat.chatAppEvent('MESSAGE'), 'plain'), 'direct', 'status'],
            [plain, slash(plain.chat.chatAppEvent('MESSAGE', { text: '/deploy' })), 'command', ''],
            [plain, plain.chat.chatAppEvent('ADDED_TO_SPACE'), 'added', '']
        ] as const

        for (const [s, body, trigger, text] of cases) {
            const [event] = await parse(s, body)

            expect(event).toEqual(expect.objectContaining({ type: 'interaction.message', trigger, text }))
            expect(event && 'direct' in event).toBe(trigger === 'direct')
        }

        // A command and joining can be in a direct message too, which their trigger does not say.
        const dm = { name: 'spaces/DM1', type: 'DM' }

        for (const type of ['ADDED_TO_SPACE', 'MESSAGE'] as const) {
            const sent = { ...slash(plain.chat.chatAppEvent('MESSAGE')), type, space: dm }

            expect(await parse(plain, sent)).toEqual([expect.objectContaining({ direct: true })])
        }

        expect(await parse(plain, plain.chat.chatAppEvent('REMOVED_FROM_SPACE'))).toEqual([])
    })

    it('takes a direct message between two people for no conversation with the app', async () => {
        const addon = await setup()
        const body = addon.chat.addonEvent('command')
        const { appCommandPayload } = body.chat as { appCommandPayload: { space: unknown } }

        appCommandPayload.space = {
            name: 'spaces/DM2',
            spaceType: 'DIRECT_MESSAGE',
            singleUserBotDm: false
        }

        const [event] = await parse(addon, body)

        expect(event).toMatchObject({ trigger: 'command', context: { channel: 'spaces/DM2' } })
        expect(event && 'direct' in event).toBe(false)
    })

    it.each<[string, object, boolean]>([
        ['the older type alone', { type: 'DM' }, true],
        [
            'the older type where the space says it is between people',
            { type: 'DM', singleUserBotDm: false },
            false
        ],
        ['the older type beside a newer one', { type: 'DM', spaceType: 'DIRECT_MESSAGE' }, false],
        ['a direct message with the app', { spaceType: 'DIRECT_MESSAGE', singleUserBotDm: true }, true]
    ])('takes %s for what it is', async (_, space, direct) => {
        const plain = await plainApp()
        const sent = { ...plain.chat.chatAppEvent('MESSAGE'), space: { name: 'spaces/DM3', ...space } }
        const [event] = await parse(plain, sent)

        expect(event && 'direct' in event).toBe(direct)
    })

    it('gives no event for being added by a mention, whose message follows', async () => {
        const addon = await setup()

        expect(await parse(addon, addon.chat.addonEvent('added', { interactionAdd: true }))).toEqual([])
    })

    it.each<[string, Record<string, unknown>, boolean]>([
        ['a gmail.com address', { email: 'Alice@gmail.com' }, true],
        ['an address of a Workspace domain', { hd: 'example.com' }, true],
        ['another verified address', {}, false],
        ['a domain that only ends alike', { email: 'alice@notgmail.com' }, false],
        ['an empty domain claim', { hd: '' }, false]
    ])('says whether Google is the authority for %s', async (_, claims, authoritative) => {
        const s = await setup({ userTokenAudiences: [ADDON_CLIENT] })
        const userIdToken = await userToken(s, claims)
        const events = await parse(s, s.chat.addonEvent('button', { parameters: BUTTON, userIdToken }))

        expect(actorOf(events)?.identityProven).toBe(true)
        expect(actorOf(events)?.emailAuthoritative).toBe(authoritative || undefined)
    })

    it.each([
        ['an unknown op', { ...BUTTON, op: 'deploy' }],
        ['no version', { op: 'run', rev: '1' }],
        ['a revision that is not a number', { ...BUTTON, rev: '1e3' }],
        ['a release revision that is not a number', { ...BUTTON, releaseRevision: '-1' }],
        ['an empty release revision', { ...BUTTON, releaseRevision: '' }],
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
