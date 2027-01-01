// SPDX-License-Identifier: Apache-2.0
// Testing an HTTP connection (11 §5.2): its base URL, and that something answers there. No credentials.

import { ConnectorError } from '@grantgate/connector-sdk'
import { createTestContext, FakeNetworkFailure } from '@grantgate/connector-sdk/testing'
import { describe, expect, it } from 'vitest'
import { http } from './index.ts'

const BASE = 'https://deploy.acme.example/api'
const SECRET = 'sentinel-secret'

async function tested(answer: () => Response | Promise<Response>, config: unknown = { baseUrl: BASE }) {
    const ctx = createTestContext({
        connection: { kind: 'http', config },
        secrets: { API_TOKEN: SECRET },
        fakes: [{ url: 'https://deploy.acme.example', fetch: async () => answer() }]
    })
    const checks = await (http.test as NonNullable<typeof http.test>)(ctx)

    return { checks, sent: ctx.http.recorder.requests }
}

const answering = (status: number, location?: string) => () =>
    new Response(null, { status, ...(location && { headers: { location } }) })

describe('testing an HTTP connection', () => {
    it('asks the base URL for its headers only, without credentials', async () => {
        const { checks, sent } = await tested(answering(200))

        expect(checks).toEqual([
            {
                id: 'reach',
                status: 'ok',
                message: expect.stringContaining('answered HTTP 200'),
                words: {
                    id: 'connection_check.http.answers',
                    params: { host: 'deploy.acme.example', status: 200 }
                }
            }
        ])
        expect(sent).toHaveLength(1)
        expect(sent[0]).toMatchObject({ method: 'HEAD', url: BASE, redirect: 'manual', body: '' })
        expect(JSON.stringify(sent)).not.toContain(SECRET)
    })

    it.each([
        [401, undefined, 'ok'],
        [404, undefined, 'ok'],
        [405, undefined, 'ok'],
        // The method is not implemented: something is there.
        [501, undefined, 'ok'],
        [301, '/api/', 'ok'],
        [301, 'https://other.acme.example/api', 'warn'],
        [429, undefined, 'warn'],
        [503, undefined, 'warn']
    ])('reads HTTP %i %s as %s', async (status, location, outcome) => {
        const { checks } = await tested(answering(status, location))
        const words = checks[0]?.words

        expect(checks[0]?.status).toBe(outcome)
        expect(words && 'id' in words && words.id).toBe(
            outcome === 'ok'
                ? 'connection_check.http.answers'
                : status === 301
                  ? 'connection_check.http.redirect'
                  : 'connection_check.http.busy'
        )
        expect(checks[0]?.message).not.toContain('other.acme')
    })

    it('warns of a target that cannot be reached, and fails a connection it may not call', async () => {
        const unreached = await tested(() => Promise.reject(new FakeNetworkFailure('connect')))

        expect(unreached.checks[0]).toMatchObject({ id: 'reach', status: 'warn' })

        const blocked = await tested(() => {
            throw new ConnectorError('egress_blocked', 'It points at a private address.', {
                retryable: false,
                sentToProvider: 'no',
                hint: 'Add it to GRANT_EGRESS_ALLOW_PRIVATE.'
            })
        })

        expect(blocked.checks[0]).toEqual({
            id: 'reach',
            status: 'fail',
            message: 'It points at a private address. Add it to GRANT_EGRESS_ALLOW_PRIVATE.'
        })
        // With no id for either sentence there is nothing to name.
        expect(blocked.checks[0]).not.toHaveProperty('words')
    })

    it('does not repeat what something unforeseen said', async () => {
        const { checks } = await tested(() => Promise.reject(new Error(`proxy said ${SECRET}`)))

        expect(checks[0]?.status).toBe('fail')
        expect(JSON.stringify(checks)).not.toContain(SECRET)
    })

    it('fails a connection without a usable base URL, and calls nothing', async () => {
        const { checks, sent } = await tested(answering(200), { baseUrl: 'https://u:p@acme.example' })

        expect(checks).toEqual([
            {
                id: 'settings',
                status: 'fail',
                message: expect.stringMatching(/base URL/),
                words: { id: 'connection_check.http.base_url' }
            }
        ])
        expect(sent).toEqual([])
    })
})

describe('the module', () => {
    it('declares http.request and binds its executor to a connection', () => {
        const ctx = createTestContext({ connection: { kind: 'http', config: { baseUrl: BASE } } })

        expect(http.manifest.executors).toEqual([
            expect.objectContaining({
                kind: 'http.request',
                mapping: { target: 'body', valueType: 'json', secretsAllowed: 'headers_auth' },
                resultModes: ['callback', 'manual', 'fire_and_forget'],
                supportsStatus: false,
                snippet: false
            })
        ])
        expect(http.create(ctx).executors?.['http.request']?.dispatch).toBeTypeOf('function')
    })
})
