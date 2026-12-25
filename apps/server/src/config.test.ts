// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from 'node:crypto'
import { createSetupTokens } from '@grantgate/auth'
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
        expect(loadConfig({ ...base(), GRANT_TRUST_PROXY: '0' }).GRANT_TRUST_PROXY).toBe(0)
        expect(loadConfig({ ...base(), GRANT_TRUST_PROXY: '' }).GRANT_TRUST_PROXY).toBe(0)
        expect(() => loadConfig({ ...base(), GRANT_TRUST_PROXY: '10.0.0.0/8' })).toThrow(/not supported yet/)
        expect(() => loadConfig({ ...base(), GRANT_TRUST_PROXY: 'true' })).toThrow(
            /GRANT_TRUST_PROXY: must be false/
        )
    })

    it('reads GRANT_LEGACY_SHIM_ORG as a URL name, or as off when blank', () => {
        expect(loadConfig(base()).GRANT_LEGACY_SHIM_ORG).toBeUndefined()
        expect(loadConfig({ ...base(), GRANT_LEGACY_SHIM_ORG: ' ' }).GRANT_LEGACY_SHIM_ORG).toBeUndefined()
        expect(loadConfig({ ...base(), GRANT_LEGACY_SHIM_ORG: ' acme ' }).GRANT_LEGACY_SHIM_ORG).toBe('acme')
    })

    it('reads what the process runs and how many jobs at a time', () => {
        expect(loadConfig(base())).toMatchObject({
            GRANT_ROLE: 'all',
            GRANT_WORKER_CONCURRENCY: 8,
            GRANT_JOB_POLL_MS: 1000
        })
        expect(
            loadConfig({
                ...base(),
                GRANT_ROLE: 'worker',
                GRANT_WORKER_CONCURRENCY: '2',
                GRANT_JOB_POLL_MS: '250'
            })
        ).toMatchObject({ GRANT_ROLE: 'worker', GRANT_WORKER_CONCURRENCY: 2, GRANT_JOB_POLL_MS: 250 })
        expect(() => loadConfig({ ...base(), GRANT_ROLE: 'scheduler' })).toThrow(
            /GRANT_ROLE: must be all, web or worker/
        )
        expect(() => loadConfig({ ...base(), GRANT_WORKER_CONCURRENCY: '0' })).toThrow(
            /GRANT_WORKER_CONCURRENCY: must be at least 1/
        )
        expect(() => loadConfig({ ...base(), GRANT_WORKER_CONCURRENCY: '1.5' })).toThrow(
            /GRANT_WORKER_CONCURRENCY: must be a whole number/
        )
        expect(() => loadConfig({ ...base(), GRANT_JOB_POLL_MS: 'soon' })).toThrow(
            /GRANT_JOB_POLL_MS: must be a number/
        )
    })

    it('reports a missing provider half together with every other problem', () => {
        expect(() =>
            loadConfig({ GRANT_BASE_URL: 'https://grant.example.com', GRANT_AUTH_GOOGLE_CLIENT_SECRET: 's' })
        ).toThrow(/GRANT_MASTER_KEY: is required[\s\S]*GRANT_AUTH_GOOGLE_CLIENT_ID: is required/)
    })

    it('refuses a GRANT_SETUP_TOKEN that is not a setup token, before anything starts', async () => {
        const { token } = await createSetupTokens().issue()

        expect(loadConfig({ ...base(), GRANT_SETUP_TOKEN: token }).GRANT_SETUP_TOKEN).toBe(token)
        expect(() => loadConfig({ ...base(), GRANT_SETUP_TOKEN: 'grant_setup_short' })).toThrow(
            /GRANT_SETUP_TOKEN: is not a setup token/
        )
        // A typo in the last character breaks the checksum.
        const typo = `${token.slice(0, -1)}${token.endsWith('0') ? '1' : '0'}`

        expect(() => loadConfig({ ...base(), GRANT_SETUP_TOKEN: typo })).toThrow(/GRANT_SETUP_TOKEN/)
    })
})
