// SPDX-License-Identifier: Apache-2.0
// Subkeys derived from the active master key (09 D-09.11): one HKDF-SHA256 label per use, so no other
// secret needs its own environment variable.

import { hkdfSync } from 'node:crypto'

export type SubkeyLabel = 'auth' | 'secret-fp' | 'link' | 'invite'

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

/** `deriveSubkey` of every configured key, the active one first: what may have signed something before a rotation. */
export function deriveSubkeys(masterKeys: readonly string[], label: SubkeyLabel): [string, ...string[]] {
    const [, ...older] = masterKeys

    return [deriveSubkey(masterKeys, label), ...older.map((key) => deriveSubkey([key], label))]
}
