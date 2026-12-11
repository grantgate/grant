// SPDX-License-Identifier: Apache-2.0
// Testing a Google Chat connection (.plan/11 §5.2, §20): the settings buttons and replies need, and the
// service account when there is a key. A connection that only posts to incoming webhooks needs neither.

import { createTestClock, createTestContext, fakeGoogleChat } from '@grantgate/connector-sdk/testing'
import { describe, expect, it } from 'vitest'
import { googleChat } from './index.ts'

const HOOK = 'https://grant.example.com/hooks/0193d1f2-0000-7000-8000-000000000001'

async function contextWith(
    config: (signer: string) => Record<string, unknown>,
    key?: 'json' | 'broken',
    outage = false
) {
    const clock = createTestClock()
    const chat = await fakeGoogleChat({ hookUrl: HOOK, spaces: ['spaces/AAAA'], now: clock.now })

    if (outage) {
        chat.failNext('token', { status: 503 })
    }

    return createTestContext({
        clock,
        fakes: chat.servers,
        baseUrl: 'https://grant.example.com',
        connection: {
            id: '0193d1f2-0000-7000-8000-000000000001',
            kind: 'google_chat',
            config: config(chat.addonSigner)
        },
        secrets:
            key === 'json'
                ? { SERVICE_ACCOUNT_KEY: chat.serviceAccount.json }
                : key === 'broken'
                  ? { SERVICE_ACCOUNT_KEY: 'not a key' }
                  : {}
    })
}

const test = googleChat.test as NonNullable<typeof googleChat.test>

describe('testing a Google Chat connection', () => {
    it('says the settings are complete and the service account signs in', async () => {
        expect(await test(await contextWith((signer) => ({ signer }), 'json'))).toEqual([
            { id: 'settings', status: 'ok', message: 'The settings buttons and replies need are complete.' },
            { id: 'service_account', status: 'ok', message: 'The service account can sign in.' }
        ])
    })

    it('warns that only incoming webhooks will work without the settings buttons need', async () => {
        expect(await test(await contextWith(() => ({})))).toEqual([
            {
                id: 'settings',
                status: 'warn',
                message: expect.stringContaining(
                    'Only incoming webhooks will work, not buttons or replies: The Google Chat connection has no signer.'
                )
            }
        ])
    })

    it('fails a service account key that cannot sign in, and says how to fix it', async () => {
        const checks = await test(await contextWith((signer) => ({ signer }), 'broken'))

        expect(checks[1]).toMatchObject({ id: 'service_account', status: 'fail' })
        expect(checks[1]?.message).toContain('SERVICE_ACCOUNT_KEY')
    })

    it('warns that cards cannot be posted as the app without a service account key', async () => {
        expect(await test(await contextWith((signer) => ({ signer })))).toEqual([
            expect.objectContaining({ id: 'settings', status: 'ok' }),
            expect.objectContaining({
                id: 'service_account',
                status: 'warn',
                message: expect.stringContaining(
                    'Cards cannot be posted to spaces as the app without SERVICE_ACCOUNT_KEY'
                )
            })
        ])
    })

    it('warns, not fails, when Google cannot be reached for a moment', async () => {
        const checks = await test(await contextWith((signer) => ({ signer }), 'json', true))

        expect(checks[1]).toMatchObject({ id: 'service_account', status: 'warn' })
    })
})
