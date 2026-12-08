// SPDX-License-Identifier: Apache-2.0
import { NO_PRIVATE_ACCESS, parseEgressAllowPrivate } from '@grantgate/connector-sdk'
import { describe, expect, it } from 'vitest'
import { loadConfig } from './config.ts'
import { createEgress } from './egress.ts'

const env = {
    GRANT_BASE_URL: 'https://grant.example.com',
    GRANT_MASTER_KEY: Buffer.alloc(32).toString('base64')
}

describe('egress', () => {
    it('reads GRANT_EGRESS_ALLOW_PRIVATE, and refuses to start on a wildcard', () => {
        expect(
            loadConfig({ ...env, GRANT_EGRESS_ALLOW_PRIVATE: '10.20.0.0/16,jenkins.internal' })
                .GRANT_EGRESS_ALLOW_PRIVATE
        ).toEqual(parseEgressAllowPrivate('10.20.0.0/16,jenkins.internal'))
        expect(loadConfig(env).GRANT_EGRESS_ALLOW_PRIVATE).toEqual(NO_PRIVATE_ACCESS)
        expect(() => loadConfig({ ...env, GRANT_EGRESS_ALLOW_PRIVATE: '0.0.0.0/0' })).toThrow(
            /GRANT_EGRESS_ALLOW_PRIVATE: "0\.0\.0\.0\/0" allows every address/
        )
    })

    it('refuses metadata and private destinations before any network access', async () => {
        const lookups: string[] = []
        const safeFetch = createEgress({
            privateAccess: NO_PRIVATE_ACCESS,
            version: 'test',
            transport: {
                resolve: async (host) => {
                    lookups.push(host)
                    return ['10.0.0.7']
                }
            }
        })

        await expect(safeFetch('http://169.254.169.254/latest/meta-data')).rejects.toMatchObject({
            code: 'egress_blocked'
        })
        await expect(safeFetch('https://internal.example.com/')).rejects.toMatchObject({
            code: 'egress_blocked',
            message: 'internal.example.com points at a private address (10.0.0.7).'
        })
        expect(lookups).toEqual(['internal.example.com'])
    })
})
