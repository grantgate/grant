// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
    crc32,
    createRunToken,
    createRunTokens,
    hashRunToken,
    isWellFormedRunToken,
    RUN_TOKEN_PREFIX,
    verifyRunToken
} from './run-token.ts'

describe('run tokens', () => {
    it('has the grant_run_ shape with a checksum', () => {
        const token = createRunToken()

        expect(token).toMatch(/^grant_run_[0-9A-Za-z]{49}$/)
        expect(isWellFormedRunToken(token)).toBe(true)
        expect(createRunToken()).not.toBe(token)
    })

    it('encodes the extremes at a fixed width', () => {
        const zeros = createRunToken(new Uint8Array(32))
        const ones = createRunToken(new Uint8Array(32).fill(255))

        expect(zeros.startsWith(`${RUN_TOKEN_PREFIX}${'0'.repeat(43)}`)).toBe(true)
        expect(ones).toHaveLength(zeros.length)
        expect(isWellFormedRunToken(zeros) && isWellFormedRunToken(ones)).toBe(true)
        expect(() => createRunToken(new Uint8Array(31))).toThrow(/32 random bytes/)
    })

    it('matches the standard CRC-32', () => {
        expect(crc32('123456789')).toBe(0xcbf43926)
    })

    it('rejects a token with a typo, a truncation or another prefix', () => {
        const token = createRunToken()
        const flipped = token.slice(0, 20) + (token[20] === 'a' ? 'b' : 'a') + token.slice(21)

        expect(isWellFormedRunToken(flipped)).toBe(false)
        expect(isWellFormedRunToken(token.slice(0, -1))).toBe(false)
        expect(isWellFormedRunToken(token.replace('grant_run_', 'grant_pat_'))).toBe(false)
        expect(isWellFormedRunToken(`${token} `)).toBe(false)
    })

    it('stores only a hash and verifies against it', async () => {
        const tokens = createRunTokens()
        const { token, hash } = await tokens.issue()

        expect(tokens.isWellFormed?.(token)).toBe(true)
        expect(tokens.isWellFormed?.(token.slice(0, -1))).toBe(false)
        expect(hash).toMatch(/^[0-9a-f]{64}$/)
        expect(hash).toBe(await hashRunToken(token))
        expect(hash).not.toContain(token.slice(10))
        expect(await tokens.verify(token, hash)).toBe(true)
        expect(await tokens.verify(token, hash.toUpperCase())).toBe(true)
        expect(await tokens.verify(createRunToken(), hash)).toBe(false)
        expect(await tokens.verify(token, hash.slice(0, -1))).toBe(false)
        expect(await tokens.verify(token, new Uint8Array([0]) as unknown as string)).toBe(false)
        expect(tokens.normalizeHash?.(hash.toUpperCase())).toBe(hash)
        expect(tokens.normalizeHash?.('z'.repeat(64))).toBeNull()
        expect(tokens.normalizeHash?.(`${hash}\n`)).toBeNull()
    })

    it('refuses a malformed token even when its hash matches', async () => {
        const malformed = 'grant_run_not-a-real-token'

        expect(await verifyRunToken(malformed, await hashRunToken(malformed))).toBe(false)
    })
})
