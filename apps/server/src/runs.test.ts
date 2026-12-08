// SPDX-License-Identifier: Apache-2.0
import { createRunTokens } from '@grantgate/auth'
import { openSqlite, type Store } from '@grantgate/db'
import type { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from './app.ts'
import { CALLBACK_BODY_LIMIT, MAX_LINK_URL, MAX_LINKS, MAX_NOTE_LENGTH } from './runs.ts'

const RUN = '0193d1f2-7a00-7000-8000-0000000000c1'
const clock = { now: () => new Date('2026-12-07T08:00:00Z') }

let store: Store
let app: Hono
let token: string

beforeEach(async () => {
    const tokens = createRunTokens()
    const issued = await tokens.issue()

    token = issued.token
    store = openSqlite(':memory:')
    app = createApp({
        version: 'test',
        baseUrl: 'https://grant.example.com',
        runs: { runs: store, tokens, clock }
    })
    await store.createRun({
        id: RUN,
        orgId: '0193d1f2-0000-7000-8000-0000000000aa',
        projectId: '0193d1f2-0000-7000-8000-0000000000bb',
        actionId: 'deploy',
        releaseId: '0193d1f2-0000-7000-8000-0000000000cc',
        environmentId: null,
        lockKey: null,
        envKey: null,
        envExclusive: false,
        status: 'queued',
        actorId: 'alice',
        source: 'web',
        now: clock.now()
    })
    await store.transition({
        id: RUN,
        from: ['queued'],
        to: 'running',
        now: clock.now(),
        patch: { callbackTokenHash: issued.hash, callbackTokenExpiresAt: new Date('2026-12-07T11:00:00Z') }
    })
})

afterEach(() => store.close())

const post = (path: string, body: string, headers: Record<string, string> = {}) =>
    app.request(`/api/v1/runs/${RUN}/${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
        body
    })

describe('run callback routes', () => {
    it('asks for the run token as a problem document', async () => {
        const response = await app.request(`/api/v1/runs/${RUN}/finish`, { method: 'POST', body: '{}' })

        expect(response.status).toBe(401)
        expect(response.headers.get('content-type')).toBe('application/problem+json')
        expect(response.headers.get('www-authenticate')).toBe('Bearer')
        expect(await response.json()).toMatchObject({
            type: 'https://docs.grantgate.dev/errors/auth.unauthenticated',
            status: 401,
            code: 'auth.unauthenticated',
            instance: `/api/v1/runs/${RUN}/finish`
        })
    })

    it('checks the token before reading the body', async () => {
        let read = false
        // highWaterMark 0: the stream is pulled only when someone reads it.
        const body = new ReadableStream(
            {
                pull(controller) {
                    read = true
                    controller.enqueue(new TextEncoder().encode('not json'))
                    controller.close()
                }
            },
            { highWaterMark: 0 }
        )
        const response = await app.request(`/api/v1/runs/${RUN}/finish`, {
            method: 'POST',
            headers: { authorization: 'Bearer grant_run_wrong', 'content-type': 'application/json' },
            body,
            duplex: 'half'
        } as RequestInit)

        expect(response.status).toBe(401)
        expect(read).toBe(false)
    })

    it.each([
        ['not JSON', 'nope', '', 'invalid_json'],
        ['an unknown status', JSON.stringify({ status: 'done' }), '/status', 'invalid_value'],
        ['an unknown field', JSON.stringify({ status: 'succeeded', extra: 1 }), '', 'unrecognized_keys'],
        [
            'a javascript: link',
            JSON.stringify({ status: 'succeeded', links: [{ label: 'x', url: 'javascript:alert(1)' }] }),
            '/links/0/url',
            'invalid_format'
        ]
    ])('refuses %s with the field to fix', async (_, body, pointer, code) => {
        const response = await post('finish', body)

        expect(response.status).toBe(422)
        expect(await response.json()).toMatchObject({
            code: 'validation.failed',
            errors: [expect.objectContaining({ pointer, code })]
        })
        expect((await store.getRunDetail(RUN))?.status).toBe('running')
    })

    it('limits a link label by what was sent, before trimming', async () => {
        const padded = `${' '.repeat(100)}Logs`
        const response = await post(
            'finish',
            JSON.stringify({ status: 'succeeded', links: [{ label: padded, url: 'https://ci/1' }] })
        )

        expect(response.status).toBe(422)
        expect(await response.json()).toMatchObject({
            errors: [expect.objectContaining({ pointer: '/links/0/label' })]
        })
    })

    it('refuses an event with nothing in it', async () => {
        const response = await post('events', '{}')

        expect(response.status).toBe(422)
        expect(await store.listRunEvents(RUN)).toEqual([])
    })

    it('accepts the largest body the schema allows', async () => {
        // Thai is 3 bytes a character in UTF-8; the note alone is about 12 KB.
        const note = 'ก'.repeat(MAX_NOTE_LENGTH)
        const links = Array.from({ length: MAX_LINKS }, (_, i) => ({
            label: `ลิงก์ ${i}`,
            url: `https://ci.example.com/${'x'.repeat(MAX_LINK_URL - 30)}`
        }))
        const response = await post('finish', JSON.stringify({ status: 'succeeded', note, links }))

        expect(response.status).toBe(200)
    })

    it('accepts the bearer scheme in any case', async () => {
        const response = await post('events', JSON.stringify({ note: 'x' }), {
            authorization: `bearer ${token}`
        })

        expect(response.status).toBe(200)
    })

    it('refuses a body over the limit', async () => {
        const response = await post(
            'finish',
            JSON.stringify({ status: 'succeeded', note: 'x'.repeat(CALLBACK_BODY_LIMIT + 1) })
        )

        expect(response.status).toBe(413)
        expect(await response.json()).toMatchObject({
            code: 'request.too_large',
            detail: `A callback body may be at most ${Math.floor(CALLBACK_BODY_LIMIT / 1024)} KB.`
        })
        expect((await store.getRunDetail(RUN))?.status).toBe('running')
    })

    it('answers the run on success', async () => {
        const response = await post('finish', JSON.stringify({ status: 'succeeded', note: 'ok' }))

        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ run: { id: RUN, number: 1, status: 'succeeded' } })
    })

    it('asks for the result again when the run keeps changing', async () => {
        const busy = createApp({
            version: 'test',
            baseUrl: 'https://grant.example.com',
            runs: { runs: { ...store, transition: async () => false }, tokens: createRunTokens(), clock }
        })
        const response = await busy.request(`/api/v1/runs/${RUN}/finish`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ status: 'succeeded' })
        })

        expect(response.status).toBe(503)
        expect(response.headers.get('retry-after')).toBe('1')
        expect(await response.json()).toMatchObject({ code: 'run.busy' })
    })

    it('is not mounted without run ports', async () => {
        const bare = createApp({ version: 'test', baseUrl: 'https://grant.example.com' })

        expect((await bare.request(`/api/v1/runs/${RUN}/finish`, { method: 'POST' })).status).toBe(404)
    })
})
