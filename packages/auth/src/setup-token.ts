// SPDX-License-Identifier: Apache-2.0
// Setup tokens (.plan/12 §3.1, D-12.24): `grant_setup_` in the shared token format (token-format.ts).

import type { SetupTokens } from '@grantgate/core'
import { hashToken, tokenFormat } from './token-format.ts'

export const SETUP_TOKEN_PREFIX = 'grant_setup_'

const format = tokenFormat(SETUP_TOKEN_PREFIX)

export function createSetupTokens(random?: () => Uint8Array): SetupTokens {
    return {
        async issue() {
            const token = format.create(random?.())

            return { token, hash: await hashToken(token) }
        },
        isWellFormed: (token) => format.isWellFormed(token),
        hash: hashToken,
        verify: (token, hash) => format.verify(token, hash)
    }
}
