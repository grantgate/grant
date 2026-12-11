// SPDX-License-Identifier: Apache-2.0
// A connection as its connector sees it (.plan/11 §5): secrets opened from the vault as asked for, a cache
// that forgets on time, and a test's checks summed up as the connection's status.

import { ConnectorError, type ConnectorModule, type HealthCheck } from '@grantgate/connector-sdk'
import { describe, expect, it } from 'vitest'
import { connectorContext, memoryKv, testConnection } from './connector-runtime.ts'
import { createSecretVault } from './secret-vault.ts'

const vault = createSecretVault([Buffer.alloc(32, 3).toString('base64')])
const ORG = '0193d1f2-0000-7000-8000-0000000000aa'
const ID = '0193d1f2-0000-7000-8000-0000000000bb'
const connection = { id: ID, orgId: ORG, kind: 'github', name: 'GitHub', config: {} }
let now = new Date('2026-12-11T08:00:00Z')
const clock = { now: () => now }
const sealed = {
    id: 'sec-1',
    name: 'PRIVATE_KEY',
    version: 2,
    ...vault.seal({ orgId: ORG, secretId: 'sec-1', version: 2 }, 'pem')
}
const log = { debug() {}, info() {}, warn() {}, error() {} }
const options = {
    store: {
        readConnectionSecret: async (scope: { orgId: string }, id: string, name: string) =>
            scope.orgId === ORG && id === ID && name === 'PRIVATE_KEY' ? sealed : undefined
    },
    vault,
    http: (async () => new Response('')) as never,
    baseUrl: 'https://grant.example.com',
    clock,
    log,
    kv: memoryKv(clock)
}
const moduleTesting = (test: () => Promise<HealthCheck[]>): ConnectorModule => ({
    manifest: { id: 'github', version: '0.0.0', displayName: 'GitHub', capabilities: [], sdkVersion: 1 },
    create: () => ({}),
    test
})

describe('the connector runtime', () => {
    it('opens a secret from the vault when the connector asks for it, and says how to set a missing one', async () => {
        const ctx = connectorContext(options, connection, new AbortController().signal)

        expect(await ctx.secrets.get('PRIVATE_KEY')).toBe('pem')
        expect(await ctx.secrets.getOptional('WEBHOOK_SECRET')).toBeUndefined()

        const missing = await ctx.secrets.get('WEBHOOK_SECRET').catch((error: unknown) => error)

        expect(missing).toBeInstanceOf(ConnectorError)
        expect(missing).toMatchObject({
            code: 'auth_failed',
            message: 'The connection has no secret WEBHOOK_SECRET.',
            options: { hint: 'Set WEBHOOK_SECRET on the connection’s page.', sentToProvider: 'no' }
        })
        expect(ctx.hookUrl).toBe(`https://grant.example.com/hooks/${ID}`)
    })

    it('forgets a cached value when its time is up', async () => {
        const kv = memoryKv(clock)

        await kv.set('jwt', 'token', 60)
        expect(await kv.get('jwt')).toBe('token')
        now = new Date(now.getTime() + 60_000)
        expect(await kv.get('jwt')).toBeUndefined()
        await kv.set('jwt', 'token', 60)
        await kv.delete('jwt')
        expect(await kv.get('jwt')).toBeUndefined()
    })

    it('sums a test up as the connection’s status, a failure first', async () => {
        const result = (checks: HealthCheck[]) =>
            testConnection(
                options,
                moduleTesting(async () => checks),
                connection
            )

        expect(await result([{ id: 'a', status: 'ok', message: 'Fine.' }])).toMatchObject({
            status: 'ok',
            detail: null
        })
        expect(
            await result([
                { id: 'a', status: 'warn', message: 'Not installed.' },
                { id: 'b', status: 'fail', message: 'Refused.' }
            ])
        ).toMatchObject({ status: 'error', detail: 'Refused.' })
        expect(await result([{ id: 'a', status: 'warn', message: 'Not installed.' }])).toMatchObject({
            status: 'degraded',
            detail: 'Not installed.',
            checkedAt: now
        })
    })

    it('fails a test that throws, saying why, and has nothing for a connector without one', async () => {
        const thrown = await testConnection(
            options,
            moduleTesting(async () => {
                throw new ConnectorError('timeout', 'GitHub did not answer.', {
                    retryable: true,
                    sentToProvider: 'unknown',
                    hint: 'Try again.'
                })
            }),
            connection
        )

        expect(thrown).toMatchObject({
            status: 'error',
            checks: [
                {
                    id: 'test',
                    status: 'fail',
                    message: 'The test could not finish: GitHub did not answer. Try again.'
                }
            ]
        })
        expect(await testConnection(options, undefined, connection)).toBeUndefined()
    })
})
