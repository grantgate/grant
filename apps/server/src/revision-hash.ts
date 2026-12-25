// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto'
import { canonicalJson } from '@grantgate/config-model'
import type { RevisionRow } from '@grantgate/db'

/** Hash the stored document, not the normalized or migrated result of parsing it. */
export function matchesRevisionHash({
    document,
    documentHash
}: Pick<RevisionRow, 'document' | 'documentHash'>): boolean {
    if (!documentHash) return false
    let canonical: string
    try {
        canonical = canonicalJson(document)
    } catch (error) {
        // A RangeError: nested too deeply to be written out, as nothing that was published is.
        if (error instanceof TypeError || error instanceof RangeError) return false
        throw error
    }
    return createHash('sha256').update(canonical).digest('hex') === documentHash
}
