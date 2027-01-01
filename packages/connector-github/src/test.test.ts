// SPDX-License-Identifier: Apache-2.0
// Testing a GitHub connection against the fake GitHub (.plan/11 §5.2): each check says what to fix.

import { ConnectorError } from '@grantgate/connector-sdk'
import {
    createTestContext,
    type FakeGitHub,
    type FakeServer,
    fakeGitHub,
    untold
} from '@grantgate/connector-sdk/testing'
import { beforeEach, describe, expect, it } from 'vitest'
import { GitHubClient } from './client.ts'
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

/** The checks as the connector answers them, what names their sentences included. */
const named = (ctx: ReturnType<typeof contextWith>) => (github.test as NonNullable<typeof github.test>)(ctx)
/** The same in English alone, once each name is seen to tell nothing that the English does not. */
const test = async (ctx: ReturnType<typeof contextWith>) =>
    (await named(ctx)).map(({ words, ...check }) => {
        const { message } = check
        if (words) expect(untold({ message, hint: message, words }), message).toEqual([])

        return check
    })
/** The id of each check's sentences, its message's first. */
const ids = async (ctx: ReturnType<typeof contextWith>) =>
    (await named(ctx)).map(
        ({ words }) =>
            words && ('id' in words ? words.id : words.message?.map((each) => 'id' in each && each.id)[0])
    )

/** What GitHub says of an installation that may run workflows, and the check that reads it. */
const GRANTED = { actions: 'write', metadata: 'read' }
const MAY_RUN = {
    id: 'permissions',
    status: 'ok',
    message: 'The App may run workflows where it is installed (Actions: Read and write).'
}

/** A repository under its own installation, whose owner has approved `granted`. */
const installed = (installationId: number, granted?: Record<string, string>) => ({
    installationId,
    workflows: {},
    ...(granted && { granted })
})

describe('testing a GitHub connection', () => {
    beforeEach(async () => {
        fake = await fakeGitHub({ now: () => now })
    })

    it('signs in as the App with the stored key, says where it is installed and that it may run workflows', async () => {
        const ctx = contextWith()

        expect(await test(ctx)).toEqual([
            { id: 'sign_in', status: 'ok', message: 'Signs in as the GitHub App Grant (fake).' },
            { id: 'installed', status: 'ok', message: 'Installed on account-41.' },
            MAY_RUN
        ])
        // Read from what GitHub says of the App: nothing is asked for and nothing is started.
        expect(ctx.http.recorder.requests.map((request) => request.method)).toEqual(['GET', 'GET'])
    })

    it.each<[string, Record<string, string>, string]>([
        ['Actions read only', { actions: 'read', metadata: 'read' }, 'Actions: Read and write'],
        ['no Actions at all', { contents: 'write', metadata: 'read' }, 'Actions: Read and write'],
        ['nothing', {}, 'Actions: Read and write, Metadata: Read-only']
    ])('fails an App that asks for %s, and says where to give it', async (_, permissions, lacked) => {
        fake = await fakeGitHub({ now: () => now, permissions })

        expect((await test(contextWith({}, { PRIVATE_KEY: fake.privateKeyPem }))).at(2)).toEqual({
            id: 'permissions',
            status: 'fail',
            message: `The App does not ask for ${lacked}, so it cannot run workflows. Give it that in its settings, under Permissions & events > Repository permissions; an owner of each account it is installed on then has to approve the change.`
        })
    })

    it('fails an App without the permission before it is installed anywhere', async () => {
        fake = await fakeGitHub({ now: () => now, repos: {}, permissions: { metadata: 'read' } })

        expect((await test(contextWith({}, { PRIVATE_KEY: fake.privateKeyPem }))).map((c) => c.id)).toEqual([
            'sign_in',
            'installed',
            'permissions',
            'webhook_secret'
        ])
    })

    it('warns of the accounts that have not approved what the App asks for, where others have', async () => {
        fake = await fakeGitHub({
            now: () => now,
            repos: {
                'acme/app': installed(41),
                'beta/app': installed(42, { actions: 'read', metadata: 'read' }),
                'gamma/app': installed(43, { metadata: 'read' })
            }
        })

        expect((await test(contextWith({}, { PRIVATE_KEY: fake.privateKeyPem }))).slice(2, -1)).toEqual([
            {
                id: 'accept_permissions',
                status: 'warn',
                message:
                    'An owner has to approve the App’s new permissions on account-42, account-43, in the request GitHub sent them: until then Actions: Read and write is not given there, and workflows cannot be run.'
            }
        ])
    })

    it('fails when no account has approved them', async () => {
        fake = await fakeGitHub({
            now: () => now,
            repos: { 'acme/app': installed(41, { actions: 'read', metadata: 'read' }) }
        })

        expect((await test(contextWith({}, { PRIVATE_KEY: fake.privateKeyPem }))).at(2)).toMatchObject({
            id: 'accept_permissions',
            status: 'fail'
        })
    })

    it('has a fake that refuses the token a run would ask for, where it was not approved', async () => {
        fake = await fakeGitHub({
            now: () => now,
            repos: { 'acme/app': installed(41, { metadata: 'read' }) }
        })
        const ctx = contextWith({}, { PRIVATE_KEY: fake.privateKeyPem })

        await expect(
            new GitHubClient(ctx).installationToken('acme/app', { actions: 'write' })
        ).rejects.toThrow('The GitHub App may not use actions=write on acme/app.')
    })

    it('has a fake with one grant for an installation, said on any of its repositories', async () => {
        const read = { actions: 'read', metadata: 'read' }
        fake = await fakeGitHub({
            now: () => now,
            repos: { 'acme/app': installed(41), 'acme/other': installed(41, read) }
        })

        expect((await test(contextWith({}, { PRIVATE_KEY: fake.privateKeyPem }))).at(2)).toMatchObject({
            id: 'accept_permissions',
            status: 'fail'
        })
        await expect(
            fakeGitHub({
                repos: { 'acme/app': installed(41, GRANTED), 'acme/other': installed(41, read) }
            })
        ).rejects.toThrow('installation 41 are granted different permissions')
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
        expect(await named(contextWith({ clientId: '' }))).toEqual([
            {
                id: 'settings',
                status: 'fail',
                message:
                    'The GitHub connection has no client ID. Copy the Client ID from the GitHub App settings.',
                words: { message: [{ id: 'github.no_client_id' }], hint: [{ id: 'github.no_client_id' }] }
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

    it('warns when the App is installed nowhere, and asks for no webhook secret', async () => {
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
                status: 'ok',
                message: expect.stringContaining('none is needed yet')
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

    it('names what each check says, so that a page can say it', async () => {
        expect(await ids(contextWith())).toEqual([
            'github.test.signs_in_as',
            'github.test.installed',
            'github.test.may_run'
        ])

        fake = await fakeGitHub({ now: () => now, repos: {} })
        expect(await ids(contextWith({}, { PRIVATE_KEY: fake.privateKeyPem }))).toEqual([
            'github.test.signs_in_as',
            'github.test.nowhere',
            'github.test.no_webhook_secret'
        ])

        const refused = await named(contextWith({ clientId: 'Iv1.someoneelse' }))

        expect(refused[0]?.words).toEqual({
            message: [{ id: 'github.test.credentials' }],
            hint: [{ id: 'github.test.credentials' }]
        })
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
        const answering = (answers: Record<string, () => Response>) =>
            createTestContext({
                now,
                fakes: [stub(answers)],
                connection: { kind: 'github', config: { apiUrl: STUB, clientId: 'Iv1.x' } },
                secrets: { PRIVATE_KEY: fake.privateKeyPem, WEBHOOK_SECRET: 'whsec' }
            })
        const run = (answers: Record<string, () => Response>) => test(answering(answers))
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
                            target_type: 'Enterprise',
                            permissions: { enterprise_organizations: 'write' }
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
                }),
                {
                    id: 'permissions',
                    status: 'warn',
                    message:
                        'Grant could not check that workflows can be run: the App is installed only on an enterprise account, which gives it no repositories. Install it on the organization or account that has them.'
                }
            ])
        })

        const enterprise = (permissions: Record<string, string>) => ({
            account: { slug: 'acme-enterprise' },
            target_type: 'Enterprise',
            permissions
        })
        const organization = (permissions: Record<string, string>) => ({
            account: { login: 'acme' },
            target_type: 'Organization',
            permissions
        })

        it.each<[string, unknown[], unknown]>([
            [
                'an organization that may run them, beside an enterprise that never can',
                [enterprise({ enterprise_organizations: 'write' }), organization(GRANTED)],
                MAY_RUN
            ],
            [
                'an organization that may not, which is then all there is to judge',
                [enterprise({ enterprise_organizations: 'write' }), organization({ metadata: 'read' })],
                expect.objectContaining({ id: 'accept_permissions', status: 'fail' })
            ],
            [
                'an enterprise that does carry Actions, judged like any other',
                [enterprise({ actions: 'read', metadata: 'read' }), organization(GRANTED)],
                expect.objectContaining({ id: 'accept_permissions', status: 'warn' })
            ]
        ])('judges %s', async (_, installations, expected) => {
            const checks = await run({
                '/app': json({ name: 'Grant', permissions: GRANTED }),
                '/app/installations': json(installations)
            })

            expect(checks.filter(({ id }) => id.includes('permissions'))).toEqual([expected])
        })

        it('counts the accounts a sentence leaves unnamed', async () => {
            const installations = Array.from({ length: 12 }, (_, id) => ({
                id,
                account: { login: `acme-${id}` },
                permissions: { metadata: 'read' }
            }))
            const checks = await named(
                createTestContext({
                    now,
                    fakes: [
                        stub({
                            '/app': json({ name: 'Grant', permissions: GRANTED }),
                            '/app/installations': json(installations)
                        })
                    ],
                    connection: { kind: 'github', config: { apiUrl: STUB, clientId: 'Iv1.x' } },
                    secrets: { PRIVATE_KEY: fake.privateKeyPem, WEBHOOK_SECRET: 'whsec' }
                })
            )
            const names = installations.slice(0, 10).map(({ account }) => account.login)

            expect(checks.slice(1).map(({ words }) => words)).toEqual(
                [
                    { id: 'github.test.installed_more', params: { names, more: 2 } },
                    {
                        id: 'github.test.approve_more',
                        params: expect.objectContaining({ names, more: 2 })
                    }
                ].map((each) => expect.objectContaining({ params: each.params }))
            )
            for (const { words, message } of checks) {
                expect(untold({ message, words }), message).toEqual([])
            }
        })

        it('reads every page of installations before judging', async () => {
            const page = (n: number) =>
                Array.from({ length: n }, (_, index) => ({
                    id: index,
                    account: { login: `suspended-${index}` },
                    suspended_at: '2026-12-01T00:00:00Z'
                }))
            const pages = [page(100), [{ id: 101, account: { login: 'acme' }, permissions: GRANTED }]]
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

        it('says it could not check what GitHub does not tell', async () => {
            expect(
                (
                    await run({
                        '/app': json({ name: 'Grant' }),
                        '/app/installations': json([{ account: { login: 'acme' } }])
                    })
                ).at(2)
            ).toEqual({
                id: 'permissions',
                status: 'warn',
                message:
                    'GitHub did not say what the App is given on acme, so Grant could not check that workflows can be run there. Check that the connection’s API URL reaches GitHub directly.'
            })
        })

        it('does not guess whose turn it is where GitHub does not say what the App asks for', async () => {
            expect(
                (
                    await run({
                        '/app': json({ name: 'Grant' }),
                        '/app/installations': json([
                            { account: { login: 'acme' }, permissions: { metadata: 'read' } }
                        ])
                    })
                ).at(2)
            ).toEqual({
                id: 'accept_permissions',
                status: 'fail',
                message:
                    'The App is not given Actions: Read and write on acme, so workflows cannot be run there. Check that the App asks for it, under Permissions & events in its settings, and that an owner there has approved it.'
            })
        })

        it('keeps the checks found when the webhook secret cannot be opened', async () => {
            const ctx = createTestContext({
                now,
                fakes: [
                    stub({
                        '/app': json({ name: 'Grant' }),
                        '/app/installations': json([{ account: { login: 'acme' }, permissions: GRANTED }])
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
                MAY_RUN,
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
                ['sign_in', 'installed', 'permissions'],
                (ctx) => Object.assign(ctx.secrets, { getOptional: broken })
            ]
        ])('keeps what was found when %s fails unexpectedly', async (id, status, before, breaks) => {
            const ctx = createTestContext({
                now,
                fakes: [
                    stub({
                        '/app': json({ name: 'Grant' }),
                        '/app/installations': json([{ account: { login: 'acme' }, permissions: GRANTED }])
                    })
                ],
                connection: { kind: 'github', config: { apiUrl: STUB, clientId: 'Iv1.x' } },
                secrets: { PRIVATE_KEY: fake.privateKeyPem, WEBHOOK_SECRET: 'whsec' }
            })
            ctx.crypto = { ...ctx.crypto }
            breaks(ctx)

            const checks = await named(ctx)

            expect(checks.map((check) => check.id)).toEqual([...before, id])
            expect(checks.at(-1)).toEqual({
                id,
                status,
                message: unexpected,
                words: { id: 'connection_check.unexpected' }
            })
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

        it.each([
            [404, 'github.test.check_url'],
            [403, 'github.test.check_app'],
            [502, 'github.test.try_again']
        ])('names what to do about an answer of %s', async (status, id) => {
            const [check] = await named(answering({ '/app': json({ message: 'No.' }, status) }))

            expect(check?.words).toMatchObject({ hint: [{ id }] })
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
