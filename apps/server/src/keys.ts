// SPDX-License-Identifier: Apache-2.0
// Subkeys derived from the active master key (09 D-09.11): one HKDF-SHA256 label per use, so no other
// secret needs its own environment variable.

import { hkdfSync } from 'node:crypto'

export type SubkeyLabel = 'auth' | 'secret-fp'

/** 32 bytes for `label`, as base64url (43 characters). */
export function deriveSubkey(masterKeys: readonly string[], label: SubkeyLabel): string {
    const [active] = masterKeys

    if (!active) {
        throw new Error('GRANT_MASTER_KEY has no key to derive from.')
    }

    const key = Buffer.from(
        hkdfSync('sha256', Buffer.from(active, 'base64'), Buffer.alloc(0), `grant:${label}`, 32)
    )

    return key.toString('base64url')
}
