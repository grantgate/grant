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
})
