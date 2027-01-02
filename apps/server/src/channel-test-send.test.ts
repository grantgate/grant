// SPDX-License-Identifier: Apache-2.0
// What is answered of one test card by what the connector did with it.

import { googleChat } from '@grantgate/connector-google-chat'
import { ConnectorError, createSafeFetch, NO_PRIVATE_ACCESS, type Notifier } from '@grantgate/connector-sdk'
import { createTestContext } from '@grantgate/connector-sdk/testing'
import { untold } from '@grantgate/words/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { channelPace, mayHaveArrived } from './card-delivery.ts'
import { sendTestCard } from './channel-test-send.ts'

const now = new Date('2026-12-20T10:00:00Z')
const channel = {
    id: 'releases',
    kind: 'google_chat' as const,
    connection: 'c',
    mode: 'webhook' as const,
    target: 'ROOM_HOOK',
    locale: 'en' as const
}

let pace: ReturnType<typeof channelPace>
let logged: string[]
let posted: unknown[]

beforeEach(() => {
    pace = channelPace()
    logged = []
    posted = []
})
afterEach(() => {
    vi.useRealTimers()
})

const refusal = (code: 'permission_denied' | 'rate_limited', retryAfterMs?: number) =>
    new ConnectorError(code, 'The chat said no.', {
        retryable: false,
        sentToProvider: 'yes',
        providerStatus: code === 'rate_limited' ? 429 : 403,
        hint: 'Ask the space.',
        ...(retryAfterMs !== undefined && { retryAfterMs })
    })

function send(
    post: Notifier['post'],
    {
        render = () => ({ body: {}, warnings: [], buttons: [] }),
        stop = new AbortController(),
        withheld
    } = {} as {
        render?: Notifier['render']
        stop?: AbortController
        withheld?: (error: unknown) => unknown
    }
) {
    const notifier = {
        render,
        post: (...args: Parameters<Notifier['post']>) => {
            posted.push(args[0])
            return post(...args)
        }
    } as unknown as Notifier

    return sendTestCard(
        {
            card: { notifier, manifest: {} as never, ...(withheld && { withheld }) },
            projectId: 'p',
            channel,
            input: {
                cardKey: 'test:1',
                locale: 'en',
                project: { name: 'Web', slug: 'web' },
                channel: { id: 'releases' },
                sentBy: 'Ann',
                sentAt: now,
                grantUrl: 'https://grant.example.com/p'
            },
            pace,
            clock: { now: () => now },
            log: { warn: (fields, message) => logged.push(JSON.stringify([message, fields])) }
        },
        stop.signal
    )
}

const throwing = (error: unknown) => () => Promise.reject(error)
const held = () => pace.left('p', channel, now.getTime())

describe('a test card', () => {
    it('goes once to the channel’s target, in its mode', async () => {
        const answer = await send(async () => ({ id: 'm' }) as never)

        expect([answer.outcome, untold(answer)]).toEqual(['sent', []])
        expect(posted).toEqual([{ mode: 'webhook', address: 'ROOM_HOOK' }])
    })

    it('was sent where the chat took it and did not say where it is', async () => {
        const unnamed = new ConnectorError('unknown', 'No name.', {
            retryable: false,
            sentToProvider: 'yes',
            providerStatus: 200
        })

        expect((await send(throwing(unnamed))).outcome).toBe('sent')
    })

    it('says what the chat refused it with', async () => {
        const answer = await send(throwing(refusal('permission_denied')))

        expect(answer).toEqual({ outcome: 'failed', message: 'The chat said no.', hint: 'Ask the space.' })
        expect(logged.join()).toContain('a test card: failed')
    })

    it('holds the channel for as long as the chat asked', async () => {
        const answer = await send(throwing(refusal('rate_limited', 30_000)))

        expect([answer.outcome, answer.retryAfterSeconds, held()]).toEqual(['failed', 30, 30_000])
    })

    it('counts the next limit as the first again once a card has gone', async () => {
        pace.limited('p', channel, now.getTime() - 60_000)

        await send(async () => ({ id: 'm' }) as never)

        expect(pace.limited('p', channel, now.getTime())).toBe(5000)
    })

    it.each([
        [
            'a lost answer',
            new ConnectorError('unavailable', 'Broke.', { retryable: true, sentToProvider: 'unknown' })
        ],
        ['a fault of the connector', new TypeError('read of undefined')],
        [
            'an unnamed error with no answer',
            new ConnectorError('unknown', 'Odd.', { retryable: false, sentToProvider: 'yes' })
        ]
    ])('is not known after %s, which is not said to have failed', async (_, error) => {
        const answer = await send(throwing(error))

        expect([answer.outcome, answer.words, untold(answer)]).toEqual([
            'unknown',
            { id: 'channel_test.unknown' },
            []
        ])
    })

    it('says and logs a failure only as it may be kept', async () => {
        const withheld = () =>
            new ConnectorError('invalid_request', 'Withheld.', { retryable: false, sentToProvider: 'no' })
        const answer = await send(throwing(new Error('https://chat.example/?token=s3cret')), { withheld })

        expect(answer.message).toBe('Withheld.')
        expect(JSON.stringify([answer, logged])).not.toContain('s3cret')
    })

    it('was not sent where it could not be drawn', async () => {
        const render = () => {
            throw new Error('no')
        }

        expect((await send(async () => ({}) as never, { render })).outcome).toBe('failed')
        expect(posted).toEqual([])
    })

    it('is not started once the time is gone, and blames the chat for nothing', async () => {
        const stop = new AbortController()
        stop.abort()

        const answer = await send(async () => ({}) as never, { stop })

        expect([answer.outcome, answer.words, untold(answer)]).toEqual([
            'failed',
            { id: 'channel_test.not_started' },
            []
        ])
        expect(posted).toEqual([])
    })

    it('is not advised to open the Card Designer when the chat refuses it as invalid', async () => {
        const invalid = new ConnectorError('invalid_request', 'Refused.', {
            retryable: false,
            sentToProvider: 'yes',
            providerStatus: 400,
            hint: 'Check the card in the Card Designer.'
        })

        const answer = await send(throwing(invalid))

        expect([answer.outcome, answer.message]).toEqual(['failed', 'Refused.'])
        expect(answer.hint).toContain('report this with the time of the test')
        expect(answer.hint).not.toContain('Designer')
        expect(logged.join()).toContain('Refused.')
        expect(logged.join()).toContain('report this with the time of the test')
        expect(logged.join()).not.toContain('Designer')
    })

    // The real connector over SafeFetch itself, which follows a redirect unless the connector says not to.
    it('is not known where the send is redirected, and nothing is followed', async () => {
        const hits: string[] = []
        const http = createSafeFetch({
            version: '0',
            policy: { privateAccess: NO_PRIVATE_ACCESS },
            transport: {
                async send({ method, url }) {
                    hits.push(`${method} ${url.host}`)
                    const moved = url.host === 'chat.googleapis.com'
                    const location = 'https://portal.example.com/blocked'

                    return {
                        status: moved ? 302 : 200,
                        statusText: '',
                        headers: new Headers(moved ? { location } : {}),
                        body: (async function* () {})(),
                        cancel: () => undefined
                    }
                }
            }
        })
        const url = 'https://chat.googleapis.com/v1/spaces/AAAA/messages?key=k&token=t'
        const ctx = createTestContext({ secrets: { ROOM_HOOK: url } })
        const { notifier } = googleChat.create({ ...ctx, http })
        let thrown: unknown

        const answer = await send((target, message) =>
            (notifier as Notifier).post(target, message).catch((error) => {
                thrown = error
                throw error
            })
        )

        expect([answer.outcome, hits]).toEqual(['unknown', ['POST chat.googleapis.com']])
        // What a card job asks of the same failure, so that no retry posts the card again.
        expect(mayHaveArrived(thrown)).toBe(true)
    })

    it('was not sent where the connector stopped before it reached the chat', async () => {
        const stop = new AbortController()
        const stopped = new ConnectorError('cancelled', 'Stopped.', {
            retryable: false,
            sentToProvider: 'no'
        })
        const answering = send(
            () => new Promise((_, reject) => stop.signal.addEventListener('abort', () => reject(stopped))),
            { stop }
        )
        stop.abort()
        const answer = await answering

        expect([answer.outcome, answer.words, untold(answer)]).toEqual([
            'failed',
            { id: 'channel_test.timed_out' },
            []
        ])
    })

    it('is not known a moment after a connector was told to stop and did not', async () => {
        vi.useFakeTimers()
        const stop = new AbortController()
        let answered: string | undefined
        const answering = send(() => new Promise(() => {}), { stop }).then((answer) => {
            answered = answer.outcome
        })
        stop.abort()
        await vi.advanceTimersByTimeAsync(999)
        expect(answered).toBeUndefined()
        await vi.advanceTimersByTimeAsync(1)
        await answering

        expect(answered).toBe('unknown')
    })
})
