// SPDX-License-Identifier: Apache-2.0
// Run tokens (.plan/12 §9, D-12.16): `grant_run_` + 32 random bytes in base62 + a CRC32 checksum in base62.
// The checksum lets secret scanners and Grant reject a mistyped or truncated token without a database
// lookup. Only the SHA-256 hash is stored. Web Crypto only, so this also runs on Workers.

import type { RunTokens } from '@grantgate/core'

export const RUN_TOKEN_PREFIX = 'grant_run_'

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
/** 62^43 > 2^256, so 32 bytes always fit. */
const BODY_LENGTH = 43
/** 62^6 > 2^32. */
const CHECKSUM_LENGTH = 6
const TOKEN = new RegExp(`^${RUN_TOKEN_PREFIX}[0-9A-Za-z]{${BODY_LENGTH + CHECKSUM_LENGTH}}$`)

function base62(value: bigint, width: number): string {
    let out = ''
    let rest = value

    while (rest > 0n) {
        out = ALPHABET[Number(rest % 62n)] + out
        rest /= 62n
    }

    return out.padStart(width, '0')
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
    let c = n

    for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }

    return c >>> 0
})

export function crc32(text: string): number {
    let crc = 0xffffffff

    for (const byte of new TextEncoder().encode(text)) {
        crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8)
    }

    return (crc ^ 0xffffffff) >>> 0
}

const checksum = (prefixAndBody: string) => base62(BigInt(crc32(prefixAndBody)), CHECKSUM_LENGTH)

/** The shape and checksum are right. Says nothing about whether the token is valid for a run. */
export function isWellFormedRunToken(token: string): boolean {
    if (!TOKEN.test(token)) {
        return false
    }

    const split = token.length - CHECKSUM_LENGTH

    return checksum(token.slice(0, split)) === token.slice(split)
}

export function createRunToken(random: Uint8Array = crypto.getRandomValues(new Uint8Array(32))): string {
    if (random.length !== 32) {
        throw new Error('A run token needs exactly 32 random bytes.')
    }

    const value = random.reduce((acc, byte) => (acc << 8n) | BigInt(byte), 0n)
    const prefixAndBody = RUN_TOKEN_PREFIX + base62(value, BODY_LENGTH)

    return prefixAndBody + checksum(prefixAndBody)
}

/** Lowercase hex SHA-256, as stored in run.callback_token_hash. */
export async function hashRunToken(token: string): Promise<string> {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))

    return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Compares in time that depends only on the length, which is fixed for hashes. */
function constantTimeEqual(a: string, b: string): boolean {
    let diff = a.length ^ b.length

    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        diff |= (a.charCodeAt(i) | 0) ^ (b.charCodeAt(i) | 0)
    }

    return diff === 0
}

export async function verifyRunToken(token: string, hash: string): Promise<boolean> {
    // Hash even a malformed token, so a wrong guess costs the same as a real check.
    const actual = await hashRunToken(token)

    return isWellFormedRunToken(token) && constantTimeEqual(actual, hash.toLowerCase())
}

export function createRunTokens(random?: () => Uint8Array): RunTokens {
    return {
        async issue() {
            const token = createRunToken(random?.())

            return { token, hash: await hashRunToken(token) }
        },
        verify: verifyRunToken
    }
}
