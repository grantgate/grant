// SPDX-License-Identifier: Apache-2.0
// API tokens (.plan/12 §7): `grant_ci_` for a project's CI and `grant_pat_` for a person, in the shared token
// format (token-format.ts). Only the SHA-256 hash is stored, with a prefix and the last four characters so
// people can tell their tokens apart.

import type { ApiTokenKind, ApiTokens } from '@grantgate/core'
import { hashToken, tokenFormat } from './token-format.ts'

export const API_TOKEN_PREFIXES = { ci: 'grant_ci_', pat: 'grant_pat_' } as const satisfies Record<
    ApiTokenKind,
    string
>

const formats = {
    ci: tokenFormat(API_TOKEN_PREFIXES.ci),
    pat: tokenFormat(API_TOKEN_PREFIXES.pat)
}

export function createApiTokens(random?: () => Uint8Array): ApiTokens {
    return {
        async issue(kind) {
            const token = formats[kind].create(random?.())

            return {
                token,
                hash: await hashToken(token),
                // `grant_ci_7Hq2` and `…a1B2`: enough to tell tokens apart, far too little to guess one.
                prefix: token.slice(0, API_TOKEN_PREFIXES[kind].length + 4),
                last4: token.slice(-4)
            }
        },
        kindOf(token) {
            return formats.ci.isWellFormed(token) ? 'ci' : formats.pat.isWellFormed(token) ? 'pat' : null
        },
        hash: hashToken
    }
}
