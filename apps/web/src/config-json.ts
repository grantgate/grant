// SPDX-License-Identifier: Apache-2.0

import { LIMITS, walkJson } from '@grantgate/config-model'
import { ApiError } from './api.ts'
import type { ErrorWord } from './error-words.ts'

/** U+0000, or half of a surrogate pair: what the server's `unstorable.ts` looks for. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: U+0000 is what it looks for
const UNSTORABLE = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

const refused = (key: ErrorWord, message: string) =>
    Object.assign(new ApiError(0, 'json', message), { terms: { key } })

/**
 * The server stores no U+0000 and no half of a surrogate pair, which JSON can write as an escape. Said here for
 * what is typed; an import is left to the server, which names the place.
 */
export function requireStorableText(document: unknown): void {
    const unstorable = (text: unknown) => typeof text === 'string' && UNSTORABLE.test(text)
    let found = false

    walkJson(document, (value, path) => {
        if (unstorable(path.at(-1)) || unstorable(value)) {
            found = true
            return 'stop'
        }
    })
    if (found) {
        throw refused(
            'json.unstorable',
            'The JSON has the character U+0000 or half of a surrogate pair in a value or key, which cannot be saved. Remove it and try again.'
        )
    }
}

/** JSON.parse can yield Infinity, which JSON.stringify would silently send as null. */
export function requireFiniteConfigNumbers(document: unknown): void {
    let error: { key: ErrorWord; message: string } | undefined
    walkJson(document, (value, path) => {
        // Allow one extra level for the document inside an export envelope.
        if (value !== null && typeof value === 'object' && path.length > LIMITS.depth + 1) {
            error = {
                key: 'json.tooDeep',
                message: 'The JSON is nested too deeply. Flatten it and try again.'
            }
            return 'stop'
        }
        if (typeof value === 'number' && !Number.isFinite(value)) {
            error = {
                key: 'json.outOfRange',
                message:
                    'A number is outside the supported JSON range. Replace it with a finite number and try again.'
            }
            return 'stop'
        }
    })
    if (error) throw refused(error.key, error.message)
}
