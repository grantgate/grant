// SPDX-License-Identifier: Apache-2.0

import type { AddressInfo } from 'node:net'
import { createChangeFeed } from '@grantgate/core'
import { serve } from '@hono/node-server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from './app.ts'
import { fakeAuth, type Person } from './auth.fixtures.ts'
import { createLiveHub, type LiveHubOptions, STREAMS_PER_PERSON } from './live-hub.ts'
import { HEARTBEAT_MS, OPENS_AT_ONCE, OPENS_PER_SESSION, STALL_MS, streamBody } from './live-routes.ts'
import { createDescribedApp } from './openapi.fixtures.ts'

const ORG = '0198a000-0000-7000-8000-000000000001'
const URL_ = 'https://grant.example/api/v1/events'
const SIGNED_IN = { cookie: '__Host-grant_session=ann' }

function setup(maxStreams = 100) {
    const people = new Map<string, Person>([['ann', { id: 'ann', active: ORG, roles: { [ORG]: 'member' } }]])
    const auth = fakeAuth(people)
    const feed = createChangeFeed(() => {})
    const hub = createLiveHub({
        feed,
        auth,
        store: {
            getRunDetail: async (id: string) => ({
                orgId: ORG,
                projectId: 'p1',
                releaseId: 'r1',
                status: id === 'run1' ? 'running' : 'queued'
            })
        } as unknown as LiveHubOptions['store'],
        clock: { now: () => new Date() },
        log: { error: () => {} },
        maxStreams
    })
    const options = {
        version: '1.0.0',
        baseUrl: 'https://grant.example',
        identity: { auth, setup: {} as never, providers: [], passkey: false, live: { hub } }
    }

    return { people, auth, hub, feed, app: createApp(options), held: createDescribedApp(options) }
}

/** The next piece of a stream as text, or null once it has ended. */
async function piece(reader: ReadableStreamDefaultReader<Uint8Array>) {
    const { value } = await reader.read()

    return value ? new TextDecoder().decode(value) : null
}

const HELLO = 'data: {"kind":"hello"}\n\n'
const RUN = 'data: {"kind":"run","runId":"run1","projectId":"p1","releaseId":"r1","status":"running"}\n\n'

afterEach(() => vi.useRealTimers())

describe('GET /api/v1/events', () => {
    it('answers only a signed-in member', async () => {
        const { held } = setup()

        expect((await held.request(URL_)).status).toBe(401)
        const elsewhere = await held.request(URL_, {
            headers: { ...SIGNED_IN, 'x-grant-organization': 'another' }
        })
        expect(elsewhere.status).toBe(409)
    })

    it('refuses a page of another site, which a browser sends the cookie for too', async () => {
        const { app, held, hub } = setup(1)
        const askedFrom = (site: string) => ({ headers: { ...SIGNED_IN, 'sec-fetch-site': site } })

        for (const site of ['same-site', 'cross-site']) {
            const refused = await held.request(URL_, askedFrom(site))
            expect(refused.status).toBe(403)
            await expect(refused.json()).resolves.toMatchObject({ code: 'auth.forbidden' })
        }

        // They took nothing: the one place is free.
        expect((await app.request(URL_, askedFrom('same-origin'))).status).toBe(200)
        hub.close()
    })

    it('says hello, what changes, and that it is alive, unheld by proxies', async () => {
        vi.useFakeTimers()
        const { app, feed, hub } = setup()

        const response = await app.request(URL_, { headers: SIGNED_IN })
        const reader = (response.body as ReadableStream<Uint8Array>).getReader()

        expect(response.status).toBe(200)
        expect(Object.fromEntries(response.headers)).toMatchObject({
            'content-type': 'text/event-stream',
            'cache-control': 'no-store',
            'x-accel-buffering': 'no',
            connection: 'close'
        })
        await expect(piece(reader)).resolves.toBe(HELLO)

        const change = piece(reader)
        feed.tell({ kind: 'run', runId: 'run1' })
        await expect(change).resolves.toBe(RUN)

        const quiet = piece(reader)
        await vi.advanceTimersByTimeAsync(HEARTBEAT_MS)
        await expect(quiet).resolves.toBe(': ping\n\n')

        const last = piece(reader)
        hub.close()
        await expect(last).resolves.toBeNull()
        expect(vi.getTimerCount()).toBe(0)
    })

    it('holds nothing for a HEAD request', async () => {
        const { app } = setup(1)

        const head = await app.request(URL_, { method: 'HEAD', headers: SIGNED_IN })

        expect(head.status).toBe(200)
        expect((await app.request(URL_, { headers: SIGNED_IN })).status).toBe(200)
    })

    it('refuses past the limits, and while it cannot tell anything, saying when to come back', async () => {
        const mine = setup()
        for (let i = 0; i < STREAMS_PER_PERSON; i++) await mine.app.request(URL_, { headers: SIGNED_IN })
        const perPerson = await mine.held.request(URL_, { headers: SIGNED_IN })
        mine.hub.close()

        const full = setup(1)
        await full.app.request(URL_, { headers: SIGNED_IN })
        const perProcess = await full.held.request(URL_, { headers: SIGNED_IN })
        full.hub.close()
        const stopping = await full.held.request(URL_, { headers: SIGNED_IN })

        const answers = await Promise.all(
            [perPerson, perProcess, stopping].map(async (response) => {
                const { code, detail } = (await response.json()) as { code: string; detail: string }

                return [response.status, code, response.headers.get('retry-after'), detail]
            })
        )
        expect(answers).toEqual([
            [429, 'rate_limited', '60', expect.stringContaining('10 live connections')],
            [429, 'rate_limited', '60', expect.stringContaining('GRANT_SSE_MAX_CONNECTIONS')],
            [503, 'events.unavailable', '5', expect.stringContaining('cannot hear')]
        ])
    })

    /** Sign-in that does not answer until told to. */
    function slowSignIn(auth: ReturnType<typeof setup>['auth']) {
        const signedIn = auth.getSession.bind(auth)
        let answer = () => {}
        const slow = new Promise<void>((resolve) => (answer = resolve))
        const asked = vi.spyOn(auth, 'getSession').mockImplementation(async (headers) => {
            await slow

            return signedIn(headers)
        })

        return { asked, answer }
    }
    const as = (cookie: string) => ({ headers: { cookie } })
    const signedInAs = (id: string) => as(`__Host-grant_session=${id}`)

    it('opens so many at once, and sends the rest away before asking who they are', async () => {
        const { app, auth, hub, people } = setup(1000)
        const ids = Array.from({ length: OPENS_AT_ONCE + 5 }, (_, i) => `p${i}`)
        for (const id of ids) people.set(id, { id, active: ORG, roles: { [ORG]: 'member' } })
        const { asked, answer } = slowSignIn(auth)
        const open = (id: string) => app.request(URL_, signedInAs(id))
        const under = ids.slice(0, OPENS_AT_ONCE).map(open)
        await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(OPENS_AT_ONCE))

        const away = await Promise.all(ids.slice(OPENS_AT_ONCE).map(open))

        expect(asked).toHaveBeenCalledTimes(OPENS_AT_ONCE)
        expect(away.map((each) => [each.status, each.headers.get('retry-after')])).toEqual([
            [503, '2'],
            [503, '3'],
            [503, '4'],
            [503, '5'],
            [503, '2']
        ])
        await expect(away[0]?.json()).resolves.toMatchObject({ code: 'events.unavailable' })

        // Each gives its place up once it has its stream, or its refusal.
        answer()
        const answered = await Promise.all(under)
        expect(answered.filter((each) => each.status === 200)).toHaveLength(OPENS_AT_ONCE)
        expect((await open(`p${OPENS_AT_ONCE}`)).status).toBe(200)
        hub.close()
    })

    it('lets one sign-in have few opens under way, however it writes its cookie', async () => {
        const { app, auth, hub, people } = setup()
        people.set('bob', { id: 'bob', active: ORG, roles: { [ORG]: 'member' } })
        const { asked, answer } = slowSignIn(auth)
        const mine = Array.from({ length: OPENS_PER_SESSION }, () => app.request(URL_, signedInAs('ann')))
        await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(OPENS_PER_SESSION))

        // The same session token, whatever stands around it or signs it.
        const again = [
            '__Host-grant_session=ann',
            '__Host-grant_session=ann.another-signature',
            '__Host-grant_session=an%6E.signed',
            '__Host-grant_session="ann.signed"',
            'lb=1; __Host-grant_session=ann; __Host-grant_session=junk',
            // No cookie at all without its =, though it is the name and a letter more.
            '__Host-grant_sessionX; __Host-grant_session=ann'
        ]
        for (const cookie of again) {
            const refused = await app.request(URL_, as(cookie))
            expect([cookie, refused.status]).toEqual([cookie, 503])
        }
        expect(asked).toHaveBeenCalledTimes(OPENS_PER_SESSION)

        // Another's are counted apart, and these freed once answered.
        const bob = app.request(URL_, signedInAs('bob'))
        await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(OPENS_PER_SESSION + 1))
        answer()
        for (const each of [...mine, bob]) expect((await each).status).toBe(200)
        expect((await app.request(URL_, signedInAs('ann'))).status).toBe(200)
        hub.close()
    })

    it('frees one place of a sign-in for each open that ends, not all of them', async () => {
        const { app, auth, hub } = setup()
        const signedIn = auth.getSession.bind(auth)
        const answers: (() => void)[] = []
        const asked = vi.spyOn(auth, 'getSession').mockImplementation(async (headers) => {
            await new Promise<void>((resolve) => answers.push(resolve))

            return signedIn(headers)
        })
        const open = () => app.request(URL_, signedInAs('ann'))
        const mine = Array.from({ length: OPENS_PER_SESSION }, open)
        await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(OPENS_PER_SESSION))

        answers[0]?.()
        expect((await mine[0])?.status).toBe(200)
        const next = open()
        await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(OPENS_PER_SESSION + 1))

        expect((await open()).status).toBe(503)
        for (const answer of answers) answer()
        for (const each of [...mine, next]) expect((await each).status).toBe(200)
        hub.close()
    })

    it('frees the place of an open that failed', async () => {
        const { app, auth } = setup()
        vi.spyOn(auth, 'getSession').mockRejectedValue(new Error('database away'))

        for (let i = 0; i <= OPENS_AT_ONCE; i++) {
            expect((await app.request(URL_, { headers: SIGNED_IN })).status).toBe(500)
        }
    })

    it('drops a reader that does not take what is written', async () => {
        vi.useFakeTimers()
        const { hub } = setup()
        const stream = hub.open({
            userId: 'ann',
            orgId: ORG,
            orgRole: 'member',
            activeOrganizationId: ORG,
            headers: new Headers(SIGNED_IN)
        })
        if (typeof stream === 'string') throw new Error(stream)
        const cut = vi.fn()
        const reader = streamBody(stream, cut).getReader()

        await reader.read()
        await vi.advanceTimersByTimeAsync(STALL_MS - 1)
        expect(stream.ended).toBeUndefined()
        await vi.advanceTimersByTimeAsync(1)

        expect(stream.ended).toBe('left')
        expect(cut).toHaveBeenCalledOnce()
        expect(vi.getTimerCount()).toBe(0)
    })

    it('frees the stream of a browser that went, and lets a stopping server close at once', async () => {
        const { app, hub } = setup(1)
        const server = serve({ fetch: app.fetch, port: 0 })
        await new Promise((resolve) => server.once('listening', resolve))
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/events`
        const open = async (signal?: AbortSignal) => {
            const response = await fetch(url, { headers: SIGNED_IN, ...(signal && { signal }) })
            const reader = response.body?.getReader()

            return { status: response.status, reader: reader as ReadableStreamDefaultReader<Uint8Array> }
        }

        const gone = new AbortController()
        const first = await open(gone.signal)
        await expect(piece(first.reader)).resolves.toBe(HELLO)
        gone.abort()
        // The one place is taken until the server has noticed.
        const second = await vi.waitFor(async () => {
            const next = await open()
            expect(next.status).toBe(200)

            return next
        })
        await expect(piece(second.reader)).resolves.toBe(HELLO)

        hub.close()
        await new Promise((resolve) => server.close(resolve))
        await expect(piece(second.reader)).resolves.toBeNull()
    })
})
