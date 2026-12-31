// SPDX-License-Identifier: Apache-2.0
// How an account is named to someone who is asked to trust what it set. Its name is its own choice, changed at
// any time, so it can claim to be anyone: only an address it has proved says which account it is.

import { elide, sanitizeValue } from '@grantgate/card-model'

export interface AccountName {
    /** The name the account chose, on one line and with no quote of its own; undefined where it has none. */
    name: string | undefined
    /** Its proved address, only for a reader who may see addresses in the project. */
    email: string | undefined
}

/** `identity` has an address only where the account has proved it: one not proved is as none. */
export function accountName(
    identity: { name: string; email: string | null } | undefined,
    addresses: boolean
): AccountName {
    // It is told inside quotes: one in the name could close them, and pass for Grant's own words.
    const chosen = sanitizeValue(identity?.name ?? '')
        .replace(/["“”„‟«»`]/g, "'")
        .replace(/\s+/g, ' ')
        .trim()

    return {
        name: chosen ? elide(chosen, 80) : undefined,
        email: (addresses && identity?.email) || undefined
    }
}
