// SPDX-License-Identifier: Apache-2.0
// The shape every Grant token shares (.plan/12 §7.2, D-12.22): a prefix such as `grant_run_`, 32 random
// bytes in base62 (43 characters), and a CRC32 of prefix and body in base62 (6 characters). The checksum
// lets secret scanners and Grant reject a mistyped or truncated token without a database lookup. Only the
// SHA-256 hash is stored. Web Crypto only, so this also runs on Workers.

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
/** 62^43 > 2^256, so 32 bytes always fit. */
const BODY_LENGTH = 43
/** 62^6 > 2^32. */
const CHECKSUM_LENGTH = 6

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

/** Lowercase hex SHA-256 of the whole token, as the database stores it. */
export async function hashToken(token: string): Promise<string> {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))

    return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Compares in time that depends only on the length, which is fixed for hashes. */
export function constantTimeEqual(a: string, b: string): boolean {
    let diff = a.length ^ b.length

    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        diff |= (a.charCodeAt(i) | 0) ^ (b.charCodeAt(i) | 0)
    }

    return diff === 0
}

export interface TokenFormat {
    prefix: string
    /** A new token from 32 random bytes (from the CSPRNG unless given, for tests). */
    create(random?: Uint8Array): string
    /** The shape and checksum are right. Says nothing about whether the token is valid for anything. */
    isWellFormed(token: string): boolean
    /** Hashes even a malformed token, so a wrong guess costs the same as a real check. */
    verify(token: string, hash: string): Promise<boolean>
}

export function tokenFormat(prefix: string): TokenFormat {
    const shape = new RegExp(`^${prefix}[0-9A-Za-z]{${BODY_LENGTH + CHECKSUM_LENGTH}}$`)
    const isWellFormed = (token: string) => {
        if (!shape.test(token)) {
            return false
        }

        const split = token.length - CHECKSUM_LENGTH

        return checksum(token.slice(0, split)) === token.slice(split)
    }

    return {
        prefix,
        create(random = crypto.getRandomValues(new Uint8Array(32))) {
            if (random.length !== 32) {
                throw new Error(`A ${prefix} token needs exactly 32 random bytes.`)
            }

            const value = random.reduce((acc, byte) => (acc << 8n) | BigInt(byte), 0n)
            const prefixAndBody = prefix + base62(value, BODY_LENGTH)

            return prefixAndBody + checksum(prefixAndBody)
        },
        isWellFormed,
        async verify(token, hash) {
            const actual = await hashToken(token)

            return isWellFormed(token) && constantTimeEqual(actual, hash.toLowerCase())
        }
    }
}
