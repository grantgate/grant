// SPDX-License-Identifier: Apache-2.0
// Testing a GitHub connection against the fake GitHub (.plan/11 §5.2): each check says what to fix.

import { ConnectorError } from '@grantgate/connector-sdk'
import {
    createTestContext,
    type FakeGitHub,
    type FakeServer,
    fakeGitHub
} from '@grantgate/connector-sdk/testing'
import { beforeEach, describe, expect, it } from 'vitest'
import { github } from './index.ts'

const now = new Date('2026-12-11T08:00:00Z')
let fake: FakeGitHub

const contextWith = (
    config: Record<string, unknown> = {},
    secrets: Record<string, string> = { PRIVATE_KEY: fake.privateKeyPem, WEBHOOK_SECRET: 'whsec' }
) =>
    createTestContext({
        now,
        fakes: [fake],
        connection: { kind: 'github', config: { apiUrl: fake.url, clientId: fake.clientId, ...config } },
        secrets
    })

const test = (ctx: ReturnType<typeof contextWith>) => (github.test as NonNullable<typeof github.test>)(ctx)

describe('testing a GitHub connection', () => {
    beforeEach(async () => {
        fake = await fakeGitHub({ now: () => now })
    })

    it('signs in as the App with the stored key and says where it is installed', async () => {
        expect(await test(contextWith())).toEqual([
            { id: 'sign_in', status: 'ok', message: 'Signs in as the GitHub App Grant (fake).' },
            { id: 'installed', status: 'ok', message: 'Installed on account-41.' }
        ])
    })

    it('signs a new JWT for every test, so a key replaced since is the one checked', async () => {
        const secrets: Record<string, string> = { PRIVATE_KEY: fake.privateKeyPem, WEBHOOK_SECRET: 'whsec' }
        const ctx = contextWith({}, secrets)

        expect((await test(ctx))[0]).toMatchObject({ id: 'sign_in', status: 'ok' })

        // Replaced with another App's key: the JWT signed before is still cached, and must not be used.
        secrets.PRIVATE_KEY = (await fakeGitHub({ now: () => now })).privateKeyPem

        expect((await test(ctx))[0]).toMatchObject({ id: 'sign_in', status: 'fail' })
    })

    it('says how to fix the settings, the key, or credentials GitHub refuses', async () => {
        expect(await test(contextWith({ clientId: '' }))).toEqual([
            {
                id: 'settings',
                status: 'fail',
                message:
                    'The GitHub connection has no client ID. Copy the Client ID from the GitHub App settings.'
            }
        ])
        expect((await test(contextWith({}, { PRIVATE_KEY: 'not a key' })))[0]).toMatchObject({
            id: 'private_key',
            status: 'fail'
        })
        expect(await test(contextWith({ clientId: 'Iv1.someoneelse' }))).toEqual([
            {
                id: 'sign_in',
                status: 'fail',
                message:
                    'GitHub refused the App credentials. Check the Client ID, and paste a current private key from the App’s settings page.'
            }
        ])
    })

    it('warns when the App is installed nowhere, or events cannot be checked', async () => {
        fake = await fakeGitHub({ now: () => now, repos: {} })

        expect(await test(contextWith({}, { PRIVATE_KEY: fake.privateKeyPem }))).toEqual([
            expect.objectContaining({ id: 'sign_in', status: 'ok' }),
            expect.objectContaining({
                id: 'installed',
                status: 'warn',
                message: expect.stringContaining('The App is not installed anywhere yet')
            }),
            expect.objectContaining({
                id: 'webhook_secret',
                status: 'warn',
                message: expect.stringContaining('Without the webhook secret')
            })
        ])
    })

    it('says GitHub could not list the installations as a warning, after signing in', async () => {
        const ctx = contextWith()

        fake.failNext('installations', { status: 500 })

        expect(await test(ctx)).toEqual([
            expect.objectContaining({ id: 'sign_in', status: 'ok' }),
            expect.objectContaining({ id: 'installed', status: 'warn' })
        ])
    })

    describe('against answers the fake does not give', () => {
        const STUB = 'https://ghe.example.test/api/v3'

        /** GitHub as a script: each path answers what is given, whatever the token. */
        const stub = (answers: Record<string, () => Response>): FakeServer => ({
            url: STUB,
            fetch: async (request) =>
                answers[new URL(request.url).pathname.replace('/api/v3', '')]?.() ??
                new Response('{}', { status: 404 })
        })
        const run = (answers: Record<string, () => Response>) =>
            test(
                createTestContext({
                    now,
                    fakes: [stub(answers)],
                    connection: { kind: 'github', config: { apiUrl: STUB, clientId: 'Iv1.x' } },
                    secrets: { PRIVATE_KEY: fake.privateKeyPem, WEBHOOK_SECRET: 'whsec' }
                })
            )
        const json =
            (body: unknown, status = 200) =>
            () =>
                new Response(JSON.stringify(body), {
                    status,
                    headers: { 'content-type': 'application/json' }
                })

        it('names enterprise installations by slug, and warns about suspended ones', async () => {
            expect(
                await run({
                    '/app': json({ name: 'Grant' }),
                    '/app/installations': json([
                        {
                            id: 7,
                            account: { slug: 'acme-enterprise', name: 'Acme' },
                            target_type: 'Enterprise'
                        },
                        { id: 8, account: { login: 'acme-old' }, suspended_at: '2026-12-01T00:00:00Z' }
                    ])
                })
            ).toEqual([
                { id: 'sign_in', status: 'ok', message: 'Signs in as the GitHub App Grant.' },
                { id: 'installed', status: 'ok', message: 'Installed on acme-enterprise.' },
                expect.objectContaining({
                    id: 'suspended',
                    status: 'warn',
                    message: expect.stringContaining('suspended on acme-old')
                })
            ])
        })

        it('reads every page of installations before judging', async () => {
            const page = (n: number) =>
                Array.from({ length: n }, (_, index) => ({
                    id: index,
                    account: { login: `suspended-${index}` },
                    suspended_at: '2026-12-01T00:00:00Z'
                }))
            const pages = [page(100), [{ id: 101, account: { login: 'acme' } }]]
            const ctx = createTestContext({
                now,
                fakes: [
                    {
                        url: STUB,
                        fetch: async (request) => {
                            const url = new URL(request.url)

                            return url.pathname.endsWith('/app/installations')
                                ? new Response(
                                      JSON.stringify(pages[Number(url.searchParams.get('page')) - 1] ?? [])
                                  )
                                : new Response(JSON.stringify({ name: 'Grant' }))
                        }
                    }
                ],
                connection: { kind: 'github', config: { apiUrl: STUB, clientId: 'Iv1.x' } },
                secrets: { PRIVATE_KEY: fake.privateKeyPem, WEBHOOK_SECRET: 'whsec' }
            })
            const checks = await test(ctx)

            expect(checks[1]).toEqual({ id: 'installed', status: 'ok', message: 'Installed on acme.' })
            expect(checks[2]).toMatchObject({
                id: 'suspended',
                message: expect.stringContaining('suspended-9 and 90 more')
            })
            expect(ctx.http.recorder.requests.map((request) => new URL(request.url).search)).toContain(
                '?per_page=100&page=2'
            )
        })

        it('keeps the checks found when the webhook secret cannot be opened', async () => {
            const ctx = createTestContext({
                now,
                fakes: [
                    stub({
                        '/app': json({ name: 'Grant' }),
                        '/app/installations': json([{ account: { login: 'acme' } }])
                    })
                ],
                connection: { kind: 'github', config: { apiUrl: STUB, clientId: 'Iv1.x' } },
                secrets: { PRIVATE_KEY: fake.privateKeyPem }
            })

            ctx.secrets.getOptional = async () => {
                throw new ConnectorError('unavailable', 'WEBHOOK_SECRET could not be opened.', {
                    retryable: false,
                    sentToProvider: 'no'
                })
            }

            expect(await test(ctx)).toEqual([
                expect.objectContaining({ id: 'sign_in', status: 'ok' }),
                expect.objectContaining({ id: 'installed', status: 'ok' }),
                {
                    id: 'webhook_secret',
                    status: 'fail',
                    message: 'WEBHOOK_SECRET could not be opened.'
                }
            ])
        })

        it('passes over an installation that is not an object', async () => {
            const checks = await run({ '/app': json({ name: 'Grant' }), '/app/installations': json([null]) })

            expect(checks).toEqual([
                expect.objectContaining({ id: 'sign_in', status: 'ok' }),
                expect.objectContaining({
                    id: 'installed',
                    status: 'warn',
                    message: expect.stringContaining('The App is not installed anywhere yet')
                })
            ])
        })

        const unexpected =
            'Grant met an unexpected error during this check. Test again; if it keeps failing, see the server log.'
        const broken = () => {
            throw new TypeError('bound-secret')
        }
        type Context = ReturnType<typeof createTestContext>
        const failOn = (ctx: Context, path: string) => {
            const http = ctx.http

            ctx.http = Object.assign(
                async (...args: Parameters<typeof http>) =>
                    String(args[0]).includes(path) ? broken() : http(...args),
                { recorder: http.recorder }
            )
        }

        it.each<[string, string, string[], (ctx: Context) => void]>([
            [
                'settings',
                'fail',
                [],
                (ctx) => Object.defineProperty(ctx.connection.config, 'clientId', { get: broken })
            ],
            ['private_key', 'fail', [], (ctx) => Object.assign(ctx.crypto, { signJwtRs256: broken })],
            ['sign_in', 'fail', [], (ctx) => failOn(ctx, '/app')],
            ['installed', 'warn', ['sign_in'], (ctx) => failOn(ctx, '/app/installations')],
            [
                'webhook_secret',
                'fail',
                ['sign_in', 'installed'],
                (ctx) => Object.assign(ctx.secrets, { getOptional: broken })
            ]
        ])('keeps what was found when %s fails unexpectedly', async (id, status, before, breaks) => {
            const ctx = createTestContext({
                now,
                fakes: [
                    stub({
                        '/app': json({ name: 'Grant' }),
                        '/app/installations': json([{ account: { login: 'acme' } }])
                    })
                ],
                connection: { kind: 'github', config: { apiUrl: STUB, clientId: 'Iv1.x' } },
                secrets: { PRIVATE_KEY: fake.privateKeyPem, WEBHOOK_SECRET: 'whsec' }
            })
            ctx.crypto = { ...ctx.crypto }
            breaks(ctx)

            const checks = await test(ctx)

            expect(checks.map((check) => check.id)).toEqual([...before, id])
            expect(checks.at(-1)).toEqual({ id, status, message: unexpected })
            expect(ctx.logs.filter((line) => line.level === 'warn')).toEqual([
                {
                    level: 'warn',
                    message: 'A connection check failed unexpectedly',
                    fields: { check: id, errorName: 'TypeError' }
                }
            ])
        })

        it('warns when the only installations are suspended', async () => {
            expect(
                (
                    await run({
                        '/app': json({ name: 'Grant' }),
                        '/app/installations': json([
                            { id: 8, account: { login: 'acme' }, suspended_at: '2026-12-01T00:00:00Z' }
                        ])
                    })
                )[1]
            ).toMatchObject({
                id: 'installed',
                status: 'warn',
                message: expect.stringContaining('The App is suspended on acme')
            })
        })

        it('warns, not fails, when GitHub is down or limiting, and says to test again', async () => {
            const [check] = await run({ '/app': json({ message: 'Service unavailable' }, 503) })

            expect(check).toMatchObject({ id: 'sign_in', status: 'warn' })
            expect(check?.message).toContain('test again in a few minutes')
        })

        it('says to check the API URL when GitHub does not know the path', async () => {
            const [check] = await run({})

            expect(check).toMatchObject({ id: 'sign_in', status: 'fail' })
            expect(check?.message).toContain('Check the API URL')
        })

        it('points at the server clock when GitHub refuses the token’s times', async () => {
            const [check] = await run({
                '/app': json(
                    {
                        message:
                            "'Issued at' claim ('iat') must be an Integer representing the time that the assertion was issued"
                    },
                    401
                )
            })

            expect(check?.message).toContain('GitHub refused the App token’s times.')
            expect(check?.message).toContain('Set the Grant server’s clock right (NTP)')
        })

        it('reads a body that is not what GitHub sends without failing the test', async () => {
            expect(
                await run({
                    '/app': () => new Response('null', { status: 200 }),
                    '/app/installations': () => new Response('{}', { status: 200 })
                })
            ).toEqual([
                { id: 'sign_in', status: 'ok', message: 'Signs in as the GitHub App.' },
                expect.objectContaining({ id: 'installed', status: 'warn' })
            ])
        })
    })
})
