// SPDX-License-Identifier: Apache-2.0
// The secret of an invitation link (12 §11.2): an HMAC over what the invitation is for, under the `invite`
// subkey of the active master key. None of it is stored. A row whose id, organization, address or role was
// changed keeps no old link good, and a new active key ends the links made under the one before.

import { createHmac, timingSafeEqual } from 'node:crypto'
import { deriveSubkey } from './keys.ts'

export interface Invited {
    id: string
    organizationId: string
    email: string
    role: string
}

export interface InvitationTokens {
    sign(invited: Invited): string
    matches(token: string, invited: Invited): boolean
}

export function createInvitationTokens(masterKeys: readonly string[]): InvitationTokens {
    const key = Buffer.from(deriveSubkey(masterKeys, 'invite'), 'base64url')
    const sign = ({ id, organizationId, email, role }: Invited) =>
        createHmac('sha256', key)
            .update(JSON.stringify([id, organizationId, email, role]))
            .digest('base64url')

    return {
        sign,
        matches(token, invited) {
            // As text, so that only the very spelling that was signed passes.
            const [expected, given] = [Buffer.from(sign(invited)), Buffer.from(token)]

            return expected.length === given.length && timingSafeEqual(expected, given)
        }
    }
}
