// SPDX-License-Identifier: Apache-2.0
// Run tokens (.plan/12 §9, D-12.22): `grant_run_` in the shared token format (token-format.ts).

import type { RunTokens } from '@grantgate/core'
import { hashToken, tokenFormat } from './token-format.ts'

export { crc32 } from './token-format.ts'

export const RUN_TOKEN_PREFIX = 'grant_run_'

const format = tokenFormat(RUN_TOKEN_PREFIX)

/** The shape and checksum are right. Says nothing about whether the token is valid for a run. */
export const isWellFormedRunToken = (token: string) => format.isWellFormed(token)

export function createRunToken(random?: Uint8Array): string {
    if (random !== undefined && random.length !== 32) {
        throw new Error('A run token needs exactly 32 random bytes.')
    }

    return format.create(random)
}

/** Lowercase hex SHA-256, as stored in run.callback_token_hash. */
export const hashRunToken = hashToken

const normalizeHash = (hash: string): string | null =>
    typeof hash === 'string' && hash.length === 64 && /^[0-9a-f]{64}$/i.test(hash) ? hash.toLowerCase() : null

export async function verifyRunToken(token: string, hash: string): Promise<boolean> {
    const normalized = normalizeHash(hash)
    const matches = await format.verify(token, normalized ?? '0'.repeat(64))
    return normalized !== null && matches
}

export function createRunTokens(random?: () => Uint8Array): RunTokens {
    return {
        async issue() {
            const token = createRunToken(random?.())

            return { token, hash: await hashRunToken(token) }
        },
        isWellFormed: isWellFormedRunToken,
        verify: verifyRunToken,
        normalizeHash
    }
}
