// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { createApiTokens } from './api-token.ts'
import { createRunTokens } from './run-token.ts'

describe('API tokens', () => {
    it('issues grant_ci_ and grant_pat_ tokens with a display prefix, last four and SHA-256 hash', async () => {
        const tokens = createApiTokens()

        for (const kind of ['ci', 'pat'] as const) {
            const issued = await tokens.issue(kind)

            expect(issued.token).toMatch(new RegExp(`^grant_${kind}_[0-9A-Za-z]{49}$`))
            expect(issued.prefix).toBe(issued.token.slice(0, `grant_${kind}_`.length + 4))
            expect(issued.last4).toBe(issued.token.slice(-4))
            expect(issued.hash).toMatch(/^[0-9a-f]{64}$/)
            expect(await tokens.hash(issued.token)).toBe(issued.hash)
            expect(tokens.kindOf(issued.token)).toBe(kind)
        }
    })

    it('knows no kind for a mistyped token or another kind of Grant token', async () => {
        const tokens = createApiTokens()
        const { token } = await tokens.issue('ci')
        const typo = `${token.slice(0, -1)}${token.endsWith('a') ? 'b' : 'a'}`

        expect(tokens.kindOf(typo)).toBeNull()
        expect(tokens.kindOf(token.replace('grant_ci_', 'grant_pat_'))).toBeNull()
        expect(tokens.kindOf((await createRunTokens().issue()).token)).toBeNull()
    })
})
