// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto'
import { canonicalJson, type ProjectConfig, parseConfig } from '@grantgate/config-model'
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

const configs = new WeakMap<object, ProjectConfig | null>()

/**
 * The config of a revision row, if its document reads as one and matches the stored hash. What was found is
 * kept with the row object, so a request that makes each read once parses and hashes a revision once.
 */
export function revisionConfig(
    row: Pick<RevisionRow, 'documentHash'>,
    documentOf: () => unknown
): ProjectConfig | undefined {
    let config = configs.get(row)
    if (config === undefined) {
        config = verifiedConfig(row.documentHash, documentOf)
        configs.set(row, config)
    }

    return config ?? undefined
}

function verifiedConfig(documentHash: string | null, documentOf: () => unknown): ProjectConfig | null {
    let document: unknown
    try {
        document = documentOf()
    } catch (error) {
        // Stored text that is no JSON.
        if (!(error instanceof SyntaxError)) throw error

        return null
    }
    const { config } = parseConfig(document)

    return config && matchesRevisionHash({ document, documentHash }) ? config : null
}
