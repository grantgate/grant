// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { createSetupTokens, SETUP_TOKEN_PREFIX } from './setup-token.ts'

describe('setup tokens', () => {
    it('issues grant_setup_ tokens with a checksum, stored only as a SHA-256 hash', async () => {
        const tokens = createSetupTokens()
        const { token, hash } = await tokens.issue()

        expect(token).toMatch(/^grant_setup_[0-9A-Za-z]{49}$/)
        expect(token.startsWith(SETUP_TOKEN_PREFIX)).toBe(true)
        expect(hash).toMatch(/^[0-9a-f]{64}$/)
        expect(await tokens.hash(token)).toBe(hash)
        expect(tokens.isWellFormed(token)).toBe(true)
        expect(await tokens.verify(token, hash)).toBe(true)
        expect(await tokens.verify(token, hash.toUpperCase())).toBe(true)
    })

    it('refuses a mistyped token, and a run token with the same body', async () => {
        const tokens = createSetupTokens(() => new Uint8Array(32).fill(7))
        const { token, hash } = await tokens.issue()
        const typo = `${token.slice(0, -1)}${token.endsWith('a') ? 'b' : 'a'}`

        expect(tokens.isWellFormed(typo)).toBe(false)
        expect(await tokens.verify(typo, await tokens.hash(typo))).toBe(false)
        expect(tokens.isWellFormed(token.replace('grant_setup_', 'grant_run_'))).toBe(false)
        expect(await tokens.verify(token, `${hash.slice(0, -1)}${hash.endsWith('0') ? '1' : '0'}`)).toBe(
            false
        )
    })
})
