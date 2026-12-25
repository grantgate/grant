// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { loadConfig } from './config.ts'
import { loginFrom, passkeyProblem } from './login.ts'

const config = (env: Record<string, string> = {}) =>
    loadConfig({
        GRANT_BASE_URL: 'https://grant.example.com',
        GRANT_MASTER_KEY: randomBytes(32).toString('base64'),
        ...env
    })

describe('loginFrom', () => {
    it('turns on no provider without its variables, and passkeys by default', () => {
        expect(loginFrom(config())).toEqual({ providers: [], passkey: true, auth: { passkey: true } })
        expect(loginFrom(config({ GRANT_AUTH_PASSKEY: 'false' }))).toMatchObject({
            passkey: false,
            auth: { passkey: false }
        })
    })

    it('turns on each provider that has its variables, in a fixed order', () => {
        const login = loginFrom(
            config({
                GRANT_AUTH_OIDC_ISSUER: 'https://sso.acme.test/realms/main/',
                GRANT_AUTH_OIDC_CLIENT_ID: 'oidc-id',
                GRANT_AUTH_OIDC_CLIENT_SECRET: 'oidc-secret',
                GRANT_AUTH_GITHUB_CLIENT_ID: 'gh-id',
                GRANT_AUTH_GITHUB_CLIENT_SECRET: 'gh-secret',
                GRANT_AUTH_GOOGLE_CLIENT_ID: 'g-id',
                GRANT_AUTH_GOOGLE_CLIENT_SECRET: 'g-secret'
            })
        )

        expect(login.providers).toEqual([
            { id: 'github', name: 'GitHub' },
            { id: 'google', name: 'Google' },
            { id: 'oidc', name: 'Single sign-on' }
        ])
        expect(login.auth).toEqual({
            passkey: true,
            github: { clientId: 'gh-id', clientSecret: 'gh-secret' },
            google: { clientId: 'g-id', clientSecret: 'g-secret' },
            oidc: [
                {
                    id: 'oidc',
                    // The trailing slash of the issuer is not doubled.
                    discoveryUrl: 'https://sso.acme.test/realms/main/.well-known/openid-configuration',
                    clientId: 'oidc-id',
                    clientSecret: 'oidc-secret'
                }
            ]
        })
    })

    it('names the OIDC button as told', () => {
        const login = loginFrom(
            config({
                GRANT_AUTH_OIDC_ISSUER: 'https://sso.acme.test',
                GRANT_AUTH_OIDC_CLIENT_ID: 'id',
                GRANT_AUTH_OIDC_CLIENT_SECRET: 'secret',
                GRANT_AUTH_OIDC_NAME: 'Acme SSO'
            })
        )

        expect(login.providers).toEqual([{ id: 'oidc', name: 'Acme SSO' }])
        expect(login.auth.oidc?.[0]?.discoveryUrl).toBe(
            'https://sso.acme.test/.well-known/openid-configuration'
        )
    })
})

describe('passkeyProblem', () => {
    it.each([
        ['https://grant.example.com', undefined],
        ['http://localhost:5173', undefined],
        ['http://grant.localhost:8080', undefined],
        ['http://grant.internal:8080', /only over https/],
        ['https://10.0.0.5', /not an IP address/],
        ['http://127.0.0.1:8080', /not an IP address/],
        ['https://[2001:db8::1]', /not an IP address/]
    ])('%s', (url, problem) => {
        const found = passkeyProblem(url)

        if (problem) {
            expect(found).toMatch(problem)
            // Turning passkeys off fixes nothing: what needs a confirmation is then refused.
            expect(found).not.toContain('GRANT_AUTH_PASSKEY')
        } else {
            expect(found).toBeUndefined()
        }
    })
})
