// SPDX-License-Identifier: Apache-2.0
// A connection as its connector sees it (.plan/11 §5): secrets opened from the vault as asked for, a cache
// that forgets on time, and a test's checks summed up as the connection's status.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    type ConnectionUses,
    ConnectorError,
    type ConnectorManifest,
    type ConnectorModule,
    type HealthCheck,
    type NotifierManifest
} from '@grantgate/connector-sdk'
import { uuidv7Generator } from '@grantgate/core'
import { openSqlite, type Store } from '@grantgate/db'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
    type ConnectorRuntimeOptions,
    connectorContext,
    connectorLogger,
    limitedLog,
    memoryKv,
    redact,
    runContext,
    TEST_TIMEOUT_MS,
    testConnection
} from './connector-runtime.ts'
import { CONNECTORS } from './connectors.ts'
import { JOB_TIMEOUT_MS } from './jobs.ts'
import { capturedLog, DRIVER, driverError, SECRET } from './leak.fixtures.ts'
import { projectSecretVault } from './project-secret-vault.ts'
import { createSecretVault, KekMissingError } from './secret-vault.ts'

const vault = createSecretVault([Buffer.alloc(32, 3).toString('base64')])
const ORG = '0193d1f2-0000-7000-8000-0000000000aa'
const ID = '0193d1f2-0000-7000-8000-0000000000bb'
const connection = {
    id: ID,
    orgId: ORG,
    kind: 'github',
    name: 'GitHub',
    config: {},
    rowVersion: 1,
    projectIds: null
}
let now = new Date('2026-12-11T08:00:00Z')
const clock = { now: () => now }
const sealed = {
    id: 'sec-1',
    name: 'PRIVATE_KEY',
    version: 2,
    ...vault.seal({ orgId: ORG, secretId: 'sec-1', version: 2 }, 'pem')
}
const log = { debug() {}, info() {}, warn() {}, error() {} }
/** The secret as the store answers it, with what a case changes of it. */
const kept = (changed: Partial<typeof sealed>) => ({
    connectionRowVersion: 1,
    secret: { ...sealed, ...changed }
})
const options = {
    store: {
        readConnectionSecret: async (scope: { orgId: string }, id: string, name: string) =>
            scope.orgId === ORG && id === ID
                ? { connectionRowVersion: 1, secret: name === 'PRIVATE_KEY' ? sealed : null }
                : undefined,
        // No project keeps a value here.
        readProjectSecret: async () => ({ connectionRowVersion: 1, secret: null })
    },
    vault,
    http: (async () => new Response('')) as never,
    baseUrl: 'https://grant.example.com',
    clock,
    log,
    kv: memoryKv(clock)
}
const moduleTesting = (test: NonNullable<ConnectorModule['test']>): ConnectorModule => ({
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
            options: {
                hint: 'Set WEBHOOK_SECRET on the connection’s page.',
                sentToProvider: 'no',
                words: { id: 'failure.secret_not_set', params: { name: 'WEBHOOK_SECRET' } }
            }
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

    it('gives the test of a chat connection the channels that send through it', async () => {
        const given: Array<ConnectionUses | undefined> = []
        const testing = moduleTesting(async (_ctx, uses) => {
            given.push(uses)
            return [{ id: 'a', status: 'ok', message: 'Fine.' }]
        })
        const chat: ConnectorModule = {
            ...testing,
            manifest: { ...testing.manifest, notifier: { modes: ['app'] } as unknown as NotifierManifest }
        }
        const asked: unknown[] = []
        const store = {
            connectionChannels: async (...args: unknown[]) => {
                asked.push(args)
                return [
                    {
                        projectId: 'p-1',
                        projectSlug: 'web',
                        channelId: 'releases',
                        mode: 'app',
                        target: 'spaces/A'
                    }
                ]
            }
        }

        await testConnection(options, chat, connection, undefined, store)
        // A connector that posts no cards has no channels to look for.
        await testConnection(options, testing, connection, undefined, store)

        expect(given).toEqual([
            { channels: [{ mode: 'app', address: 'spaces/A', usedBy: 'web/releases' }] },
            { channels: [] }
        ])
        // One more than it gives the test, to know whether there are more.
        expect(asked).toEqual([[{ orgId: connection.orgId }, connection.id, 501, null]])
        // Only the channels of projects that may use the connection are read for its test.
        await testConnection(options, chat, { ...connection, projectIds: ['p'] }, undefined, store)
        expect(asked.at(-1)).toEqual([{ orgId: connection.orgId }, connection.id, 501, ['p']])

        const row = {
            projectId: 'p-1',
            projectSlug: 'web',
            channelId: 'releases',
            mode: 'app',
            target: 'spaces/A'
        }
        const many = { connectionChannels: async () => Array.from({ length: 501 }, () => row) }
        await testConnection(options, chat, connection, undefined, many)

        expect(given.at(-1)?.channels).toHaveLength(500)
        expect(given.at(-1)?.more).toBe(true)
    })

    it('stops a test when its caller says to, as well as at its own limit', async () => {
        const signals: AbortSignal[] = []
        const seen = moduleTesting(async (ctx) => {
            signals.push(ctx.signal)
            return [{ id: 'a', status: 'ok', message: 'Fine.' }]
        })
        const caller = new AbortController()

        await testConnection(options, seen, connection)
        await testConnection(options, seen, connection, caller.signal)

        expect(signals.map((signal) => signal.aborted)).toEqual([false, false])
        caller.abort(new DOMException('The job ran out of time.', 'TimeoutError'))
        expect(signals[1]?.aborted).toBe(true)
        expect(signals[0]?.aborted).toBe(false)
    })

    it('has no result when its caller stopped it, and stops within a job’s time', async () => {
        const caller = new AbortController()
        const stopped = new DOMException('The job ran out of time.', 'TimeoutError')
        const waiting = moduleTesting(
            (ctx) =>
                new Promise((_, reject) => {
                    ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason))
                })
        )
        const pending = testConnection(options, waiting, connection, caller.signal)

        caller.abort(stopped)
        await expect(pending).rejects.toBe(stopped)

        // A connector that turns its cancelled request into a failed check, and returns.
        const another = new AbortController()
        const swallowed = testConnection(
            options,
            moduleTesting(
                (ctx) =>
                    new Promise((resolve) => {
                        ctx.signal.addEventListener('abort', () =>
                            resolve([
                                { id: 'sign_in', status: 'fail', message: 'The request was cancelled.' }
                            ])
                        )
                    })
            ),
            connection,
            another.signal
        )

        another.abort(stopped)
        await expect(swallowed).rejects.toBe(stopped)
        expect(TEST_TIMEOUT_MS).toBeLessThan(JOB_TIMEOUT_MS)
    })

    it('says a secret that could not be opened was never sent anywhere', async () => {
        const broken = connectorContext(
            {
                ...options,
                store: {
                    ...options.store,
                    readConnectionSecret: async () => {
                        throw new Error('connection terminated')
                    }
                }
            },
            connection,
            new AbortController().signal
        )

        await expect(broken.secrets.get('PRIVATE_KEY')).rejects.toMatchObject({
            code: 'unavailable',
            message: "Grant could not open the connection's secret PRIVATE_KEY.",
            options: { retryable: true, sentToProvider: 'no' }
        })
        await expect(broken.secrets.getOptional('PRIVATE_KEY')).rejects.toMatchObject({
            options: { sentToProvider: 'no' }
        })
    })

    it('keeps Grant’s own word on a master key that is missing', async () => {
        const broken = connectorContext(
            {
                ...options,
                store: {
                    ...options.store,
                    readConnectionSecret: () => Promise.reject(new KekMissingError('0123456789abcdef'))
                }
            },
            connection,
            new AbortController().signal
        )

        await expect(broken.secrets.get('PRIVATE_KEY')).rejects.toThrow(
            /^Grant could not open the connection's secret PRIVATE_KEY: No GRANT_MASTER_KEY has id 0123456789abcdef, .* and restart\.$/
        )
    })

    it.each([
        ['a database that cannot be read', () => Promise.reject(driverError()), DRIVER],
        [
            'a secret that is cut short',
            async () => kept({ wrappedDek: 'v1.AAAA.AAAA' }),
            { errorName: 'GrantError', reason: 'A sealed secret is cut short.' }
        ],
        [
            'a secret in no known format',
            async () => kept({ wrappedDek: 'plain' }),
            { errorName: 'GrantError', reason: 'A sealed secret is not in the v1 format.' }
        ],
        [
            'a secret moved from where it was sealed',
            async () => kept({ version: 3 }),
            { errorName: 'GrantError', reason: 'A sealed secret failed its integrity check.' }
        ]
    ])('logs why a secret could not be opened: %s', async (_, readConnectionSecret, why) => {
        const captured = capturedLog()
        const broken = connectorContext(
            {
                ...options,
                store: { ...options.store, readConnectionSecret },
                log: connectorLogger(captured.log)
            },
            connection,
            new AbortController().signal
        )

        await expect(broken.secrets.getOptional('PRIVATE_KEY')).rejects.toThrow(/PRIVATE_KEY/)
        expect(captured.entries()).toMatchObject([
            { msg: 'Could not open a connection’s secret', connectionId: ID, name: 'PRIVATE_KEY', ...why }
        ])
        expect(captured.text()).not.toContain(SECRET)
    })

    it('joins the hook URL to a base URL that ends in a slash without doubling it', () => {
        const ctx = connectorContext(
            { ...options, baseUrl: 'https://grant.example.com//' },
            connection,
            new AbortController().signal
        )

        expect(ctx.baseUrl).toBe('https://grant.example.com')
        expect(ctx.hookUrl).toBe(`https://grant.example.com/hooks/${ID}`)
    })

    it('does not cache what has no lifetime to keep', async () => {
        const kv = memoryKv(clock)

        for (const ttl of [Number.NaN, 0, -5, Number.POSITIVE_INFINITY]) {
            await kv.set('token', 'value', ttl)
            expect(await kv.get('token')).toBeUndefined()
        }
    })

    it('keeps what names the worst check only where its message is kept whole', async () => {
        const words = { id: 'github.app_refused' }
        const detail = async (message: string) => {
            const found = await testConnection(
                options,
                moduleTesting(async () => [{ id: 'a', status: 'fail', message, words }]),
                connection
            )

            return [found?.detail?.length, found?.words]
        }

        expect(await detail('x'.repeat(500))).toEqual([500, words])
        expect(await detail('x'.repeat(501))).toEqual([500, undefined])
    })

    it('says what a test that threw something odd threw, and never cuts a character in half', async () => {
        const odd = await testConnection(
            options,
            moduleTesting(async () => {
                throw 'not an error'
            }),
            connection
        )

        expect(odd?.checks[0]?.message).toBe(
            'The test could not finish: Grant met an unexpected error. Test again; if it keeps failing, see the server log.'
        )

        const long = await testConnection(
            options,
            moduleTesting(async () => [{ id: 'a', status: 'fail', message: `${'x'.repeat(499)}😀and more` }]),
            connection
        )

        expect(long?.detail).toBe(`${'x'.repeat(499)}😀`)
    })

    it('logs what connectors log with every credential replaced', () => {
        const lines: Array<{ fields: object; message: string }> = []
        const sink = (fields: object, message: string) => lines.push({ fields, message })
        const logger = connectorLogger({ debug: sink, info: sink, warn: sink, error: sink })

        logger.warn('GitHub refused', {
            status: 401,
            request: { headers: { Authorization: 'Bearer abc', accept: 'json' } },
            installationToken: 'ghs_x',
            items: [{ private_key: 'pem' }]
        })

        expect(lines).toEqual([
            {
                message: 'GitHub refused',
                fields: {
                    status: 401,
                    request: { headers: { Authorization: '[redacted]', accept: 'json' } },
                    installationToken: '[redacted]',
                    items: [{ private_key: '[redacted]' }]
                }
            }
        ])
        expect(redact('plain')).toBe('plain')
    })

    it('caches apart for each version of a connection, so nothing made from a key or address since changed is reused', async () => {
        const kv = memoryKv(clock)
        const at = (rowVersion: number) =>
            connectorContext({ ...options, kv }, { ...connection, rowVersion }, new AbortController().signal)

        await at(1).kv.set('github:token', 'made with the old key', 3600)

        expect(await at(1).kv.get('github:token')).toBe('made with the old key')
        expect(await at(2).kv.get('github:token')).toBeUndefined()
        const { rowVersion: _, projectIds: __, ...told } = connection

        expect(at(2).connection).toEqual(told)
    })

    // A connector keeps what it is doing by this object: without it, each request would fetch for itself.
    it('gives every request of one version of a connection the same cache object', () => {
        const kv = memoryKv(clock)
        const at = (rowVersion: number, id = connection.id) =>
            connectorContext(
                { ...options, kv },
                { ...connection, id, rowVersion },
                new AbortController().signal
            ).kv

        expect(at(1)).toBe(at(1))
        expect(at(2)).not.toBe(at(1))
        expect(at(2)).toBe(at(2))
        expect(at(2, '0193d1f2-0000-7000-8000-0000000000ff')).not.toBe(at(2))
        expect(
            connectorContext({ ...options, kv: memoryKv(clock) }, connection, new AbortController().signal).kv
        ).not.toBe(connectorContext({ ...options, kv }, connection, new AbortController().signal).kv)
    })

    it('lets go of what a connection not asked for in an hour was doing', () => {
        const kv = memoryKv(clock)
        const at = (id: string) =>
            connectorContext({ ...options, kv }, { ...connection, id }, new AbortController().signal).kv
        const other = '0193d1f2-0000-7000-8000-0000000000ff'
        const idle = at(connection.id)
        const used = at(other)

        now = new Date(now.getTime() + 30 * 60_000)
        expect(at(other)).toBe(used)
        now = new Date(now.getTime() + 30 * 60_000)
        // Asking is what sweeps.
        expect(at(other)).toBe(used)
        expect(at(connection.id)).not.toBe(idle)
    })

    // A connection changed leaves what its old version cached, which nothing asks for again.
    it('drops expired entries when another is kept, asked for or not', async () => {
        const kv = memoryKv(clock)
        const start = now

        await kv.set('old@1:jwks', 'keys', 60)
        await kv.set('long', 'kept', 7200)
        now = new Date(start.getTime() + 120_000)
        await kv.set('new@2:jwks', 'keys', 60)
        // With the clock back, only what was really dropped is gone.
        now = start

        expect(await kv.get('old@1:jwks')).toBeUndefined()
        expect(await kv.get('long')).toBe('kept')
    })

    it('writes a line only while it may', () => {
        const written: string[] = []
        const write = (message: string) => written.push(message)
        let left = 2
        const limited = limitedLog({ debug: write, info: write, warn: write, error: write }, () => left-- > 0)

        limited.warn('one')
        limited.error('two')
        limited.info('three')
        limited.debug('four')

        expect(written).toEqual(['one', 'two'])
    })

    it('writes nothing deeper than it reads', () => {
        const deep = { a: { b: { c: { d: { e: { f: { g: { token: 'ghs_x' } } } } } } } }

        expect(JSON.stringify(redact(deep))).not.toContain('ghs_x')
        expect(JSON.stringify(redact(deep))).toContain('[truncated]')
    })
})

describe('the secrets of a connection that changes after its address was read', () => {
    const ids = uuidv7Generator()

    it('are not used, whether it changed or is gone', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'grant-runtime-'))
        const store = openSqlite(join(dir, 'grant.db'))

        try {
            const id = ids.next()
            const secretId = ids.next()

            await store.createConnection({
                id,
                orgId: ORG,
                kind: 'http',
                name: 'Deploys',
                config: { baseUrl: 'https://old.acme.example' },
                connectorVersion: '0.0.0',
                createdBy: 'alice',
                now,
                secrets: [
                    {
                        id: secretId,
                        name: 'TOKEN',
                        version: 1,
                        ...vault.seal({ orgId: ORG, secretId, version: 1 }, 'a')
                    }
                ]
            })

            const seen = async () => {
                const row = await store.getConnection({ orgId: ORG }, id)

                if (!row) throw new Error('the connection is gone')

                return connectorContext({ ...options, store }, row, new AbortController().signal)
            }
            const before = await seen()

            expect(await before.secrets.get('TOKEN')).toBe('a')

            await store.updateConnection(
                { orgId: ORG },
                {
                    id,
                    expectedRowVersion: 1,
                    config: { baseUrl: 'https://new.acme.example' },
                    movesAddress: { confirmed: 0 },
                    put: [
                        {
                            id: secretId,
                            name: 'TOKEN',
                            version: 2,
                            ...vault.seal({ orgId: ORG, secretId, version: 2 }, 'for the new address')
                        }
                    ],
                    by: 'alice',
                    now
                }
            )

            const unsent = {
                code: 'unavailable',
                options: { retryable: true, sentToProvider: 'no', words: { id: 'failure.connection_moved' } }
            }

            // One it has, one it has not, asked for either way: what it keeps now is of another address.
            for (const name of ['TOKEN', 'OTHER']) {
                await expect(before.secrets.get(name)).rejects.toMatchObject(unsent)
                await expect(before.secrets.getOptional(name)).rejects.toMatchObject(unsent)
            }

            const after = await seen()

            expect(await after.secrets.get('TOKEN')).toBe('for the new address')
            await store.deleteConnection({ orgId: ORG }, id)
            await expect(after.secrets.getOptional('TOKEN')).rejects.toMatchObject(unsent)
        } finally {
            await store.close()
            rmSync(dir, { recursive: true, force: true })
        }
    })
})

describe('the values a project keeps, for the work of its runs', () => {
    const ids = uuidv7Generator()
    const http = CONNECTORS.get('http') as ConnectorManifest
    const signal = () => new AbortController().signal
    let dir: string
    let store: Store
    let id: string
    let web: string

    /** A secret as the store keeps a connection's. */
    const shared = (name: string, value: string) => {
        const secretId = ids.next()
        const slot = { orgId: ORG, secretId, version: 1 }

        return { id: secretId, name, version: 1, ...vault.seal(slot, value) }
    }
    /** Keeps a value of the project's, sealed for `sealedFor`: the project itself unless a case says. */
    const keep = async (name: string, value: string, sealedFor = web, connectionRowVersion = 1) => {
        const secretId = ids.next()
        const at = { orgId: ORG, projectId: sealedFor, connectionId: id, name, secretId, version: 1 }
        const result = await store.writeProjectSecret(
            { orgId: ORG },
            {
                projectId: web,
                connectionId: id,
                connectionRowVersion,
                secret: { id: secretId, name, version: 1, ...projectSecretVault(vault).sealFor(at, value) },
                by: 'alice',
                now
            }
        )

        expect(result).toBe('written')
    }
    const connected = async () => {
        const row = await store.getConnection({ orgId: ORG }, id)

        if (!row) throw new Error('the connection is gone')

        return row
    }
    const ofRun = async (
        projectId = web,
        manifest = http,
        runtime: ConnectorRuntimeOptions = { ...options, store }
    ) => runContext(runtime, await connected(), signal(), { projectId, manifest })

    beforeEach(async () => {
        dir = mkdtempSync(join(tmpdir(), 'grant-runtime-'))
        store = openSqlite(join(dir, 'grant.db'))
        id = ids.next()
        web = ids.next()
        await store.createProject({ id: web, orgId: ORG, slug: 'web', name: 'Web', now })
        await store.createConnection({
            id,
            orgId: ORG,
            kind: 'http',
            name: 'Deploys',
            config: { baseUrl: 'https://deploy.acme.example' },
            connectorVersion: '0.0.0',
            createdBy: 'alice',
            now,
            secrets: [shared('TOKEN', 'the shared one'), shared('SHARED', 'only shared')]
        })
        await keep('TOKEN', 'the project’s own')
        await keep('OWN', 'only the project’s')
    })

    afterEach(async () => {
        await store.close()
        rmSync(dir, { recursive: true, force: true })
    })

    it('are read before the connection’s, and only for the run’s own project', async () => {
        const ctx = await ofRun()

        expect(await ctx.secrets.get('TOKEN')).toBe('the project’s own')
        expect(await ctx.secrets.get('OWN')).toBe('only the project’s')
        expect(await ctx.secrets.get('SHARED')).toBe('only shared')
        expect(await ctx.secrets.getOptional('NONE')).toBeUndefined()
        await expect(ctx.secrets.get('NONE')).rejects.toMatchObject({
            code: 'auth_failed',
            message: 'Neither the project nor the connection has a secret NONE.',
            options: { sentToProvider: 'no', words: { id: 'failure.secret_missing' } }
        })

        const docs = ids.next()

        await store.createProject({ id: docs, orgId: ORG, slug: 'docs', name: 'Docs', now })
        expect(await (await ofRun(docs)).secrets.get('TOKEN')).toBe('the shared one')
        expect(await (await ofRun(docs)).secrets.getOptional('OWN')).toBeUndefined()
    })

    it('are read by nothing else, nor for a connector that keeps none', async () => {
        const plain = connectorContext({ ...options, store }, await connected(), signal())
        const github = await ofRun(web, CONNECTORS.get('github') as ConnectorManifest)

        for (const ctx of [plain, github]) {
            expect(await ctx.secrets.get('TOKEN')).toBe('the shared one')
            expect(await ctx.secrets.getOptional('OWN')).toBeUndefined()
        }
    })

    it('never give way to the connection’s when one cannot be read or opened', async () => {
        await keep('SHARED', 'moved here from another project', ids.next())

        const unreadable = await ofRun(web, http, {
            ...options,
            store: {
                ...store,
                readProjectSecret: async () => {
                    throw new Error('connection terminated')
                }
            }
        })

        for (const [ctx, name] of [
            [await ofRun(), 'SHARED'],
            [unreadable, 'TOKEN']
        ] as const) {
            await expect(ctx.secrets.getOptional(name)).rejects.toMatchObject({
                code: 'unavailable',
                message: expect.stringContaining(`the project's secret ${name}`),
                options: { sentToProvider: 'no' }
            })
        }
    })

    it('are not used once the address has changed, nor is the connection’s in their place', async () => {
        const ctx = await ofRun()

        await store.updateConnection(
            { orgId: ORG },
            {
                id,
                expectedRowVersion: 1,
                config: { baseUrl: 'https://elsewhere.example' },
                movesAddress: { confirmed: 2 },
                by: 'alice',
                now
            }
        )

        // A value set since, for the new address, must not go to the old one.
        await keep('NEW', 'set for elsewhere', web, 2)

        // The move removed the project's values: that is not their absence at the old address.
        for (const name of ['TOKEN', 'OWN', 'SHARED', 'NEW']) {
            await expect(ctx.secrets.getOptional(name)).rejects.toMatchObject({
                options: { sentToProvider: 'no', words: { id: 'failure.connection_moved' } }
            })
        }
    })
})
