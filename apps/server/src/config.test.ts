// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { loadConfig } from './config.ts'

const key = () => randomBytes(32).toString('base64')

describe('loadConfig', () => {
    it('accepts a minimal valid environment and applies defaults', () => {
        const config = loadConfig({ GRANT_BASE_URL: 'https://grant.example.com', GRANT_MASTER_KEY: key() })

        expect(config.GRANT_PORT).toBe(8080)
        expect(config.GRANT_MASTER_KEY).toHaveLength(1)
    })

    it('accepts several master keys for rotation', () => {
        const config = loadConfig({
            GRANT_BASE_URL: 'https://grant.example.com',
            GRANT_MASTER_KEY: `${key()},${key()}`
        })

        expect(config.GRANT_MASTER_KEY).toHaveLength(2)
    })

    it('lists every problem at once', () => {
        expect(() => loadConfig({ GRANT_MASTER_KEY: 'short' })).toThrow(
            /GRANT_BASE_URL[\s\S]*GRANT_MASTER_KEY/
        )
    })

    const base = () => ({ GRANT_BASE_URL: 'https://grant.example.com', GRANT_MASTER_KEY: key() })

    it('turns login providers on when both halves are set, and says which half is missing', () => {
        const config = loadConfig({
            ...base(),
            GRANT_AUTH_GITHUB_CLIENT_ID: 'id',
            GRANT_AUTH_GITHUB_CLIENT_SECRET: 'secret',
            GRANT_AUTH_GOOGLE_CLIENT_ID: '  '
        })

        expect(config.GRANT_AUTH_GITHUB_CLIENT_ID).toBe('id')
        expect(config.GRANT_AUTH_GOOGLE_CLIENT_ID).toBeUndefined()
        expect(config.GRANT_AUTH_PASSKEY).toBe(true)
        expect(() => loadConfig({ ...base(), GRANT_AUTH_GOOGLE_CLIENT_SECRET: 'secret' })).toThrow(
            /GRANT_AUTH_GOOGLE_CLIENT_ID: is required when GRANT_AUTH_GOOGLE_CLIENT_SECRET is set/
        )
        expect(() => loadConfig({ ...base(), GRANT_AUTH_OIDC_ISSUER: 'https://sso.acme.test' })).toThrow(
            /GRANT_AUTH_OIDC_CLIENT_ID: is required[\s\S]*GRANT_AUTH_OIDC_CLIENT_SECRET: is required/
        )
        expect(() =>
            loadConfig({
                ...base(),
                GRANT_AUTH_OIDC_ISSUER: 'http://sso.acme.test',
                GRANT_AUTH_OIDC_CLIENT_ID: 'id',
                GRANT_AUTH_OIDC_CLIENT_SECRET: 'secret'
            })
        ).toThrow(/GRANT_AUTH_OIDC_ISSUER: must be an https:\/\/ issuer URL/)
    })

    it('reads GRANT_TRUST_PROXY as false or a number of proxies', () => {
        expect(loadConfig(base()).GRANT_TRUST_PROXY).toBe(0)
        expect(loadConfig({ ...base(), GRANT_TRUST_PROXY: '2' }).GRANT_TRUST_PROXY).toBe(2)
        expect(() => loadConfig({ ...base(), GRANT_TRUST_PROXY: 'true' })).toThrow(
            /GRANT_TRUST_PROXY: must be false/
        )
    })
})
