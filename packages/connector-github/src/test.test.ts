// SPDX-License-Identifier: Apache-2.0
// Testing a GitHub connection against the fake GitHub (.plan/11 §5.2): each check says what to fix.

import { createTestContext, type FakeGitHub, fakeGitHub } from '@grantgate/connector-sdk/testing'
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
})
