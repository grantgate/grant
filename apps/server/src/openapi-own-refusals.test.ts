// SPDX-License-Identifier: Apache-2.0
// A route that keeps another tool's contract: what the document says of it, and that it is held to that.

import { Hono } from 'hono'
import { expect, it, describe as suite } from 'vitest'
import { z } from 'zod'
import { describe, type RouteDoc } from './api-docs.ts'
import { described } from './openapi.fixtures.ts'
import { errorsOf, openapiDocument } from './openapi.ts'

const sent = z.looseObject({ secret: z.string() })
const refusal = z.strictObject({ ok: z.literal(false), error: z.string() })
const doc: RouteDoc = {
    id: 'old',
    summary: 'Keeps an older contract.',
    caller: 'sharedSecret',
    answers: { 200: z.union([z.strictObject({ ok: z.literal(true) }), refusal]) },
    ownRefusals: {
        body: refusal,
        statuses: { 401: 'The secret does not match.', 429: 'Too many requests.' },
        retryAfter: [429]
    }
}

/** An app whose route answers as `status`, `body` and `headers` say. */
function app(status: number, body: unknown, headers: Record<string, string> = {}) {
    const hono = new Hono()

    hono.post('/old', describe(doc, sent))
    hono.post('/old', async (c) => {
        await c.req.text()

        return c.json(body as object, status as 200, headers)
    })

    return described(hono)
}

const send = (to: Hono, body: unknown = { secret: 's' }) =>
    to.request('/old', { method: 'POST', body: JSON.stringify(body) })

suite('a route that words its own refusals', () => {
    it('is written with its own statuses and body, and no problem details', () => {
        const document = openapiDocument(app(200, {}).routes, '1.0.0', 'session') as any
        const operation = document.paths['/old'].post

        expect(operation.security).toEqual([])
        expect(Object.keys(operation.responses)).toEqual(['200', '401', '429'])
        expect(operation.responses['401']).toMatchObject({ description: 'The secret does not match.' })
        expect(operation.responses['429'].headers).toHaveProperty('Retry-After')
        expect(operation.responses['401'].headers).toBeUndefined()
        expect(JSON.stringify(operation)).not.toContain('problem+json')
        expect(errorsOf('POST', [{ doc, body: sent }])).toEqual({})
    })

    it.each<[string, number, unknown, Record<string, string>]>([
        ['a refusal', 401, { ok: false, error: 'unauthorized' }, {}],
        ['a refusal to wait', 429, { ok: false, error: 'too many' }, { 'retry-after': '60' }],
        ['a success', 200, { ok: true }, {}]
    ])('takes %s as described', async (_, status, body, headers) => {
        expect((await send(app(status, body, headers))).status).toBe(status)
    })

    it('lets what was refused with 200 be sent in any shape', async () => {
        expect((await send(app(200, { ok: false, error: 'no' }), {})).status).toBe(200)
    })

    it.each<[string, number, unknown, Record<string, string>, unknown]>([
        ['a status it does not list', 409, { ok: false, error: 'x' }, {}, undefined],
        ['another body', 401, { error: 'x' }, {}, undefined],
        ['no Retry-After where one is said', 429, { ok: false, error: 'x' }, {}, undefined],
        [
            'a Retry-After where none is said',
            401,
            { ok: false, error: 'x' },
            { 'retry-after': '1' },
            undefined
        ],
        ['a success for what it does not describe', 200, { ok: true }, {}, {}]
    ])('fails a test for %s', async (_, status, body, headers, request) => {
        await expect(send(app(status, body, headers), request)).rejects.toThrow('/old answered')
    })
})
