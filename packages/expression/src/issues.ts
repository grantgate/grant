// SPDX-License-Identifier: Apache-2.0
// Diagnostics shared by the CEL and template engines (.plan/07 §8.2, §11.7).

import type { Words } from '@grantgate/words'

export interface Issue {
    /** EXP-* or TPL-* */
    code: string
    severity: 'error' | 'warning'
    message: string
    /** What names the message, so that a page can say it in another language. */
    words?: Words | undefined
    range?: { start: number; end: number }
    /** Refused, though a published document can hold it: an export or import only warns of it. */
    wasAllowed?: true
    /** Refused for what all the conditions of one unit of work take together, not for anything in itself. */
    together?: true
    /** Refused for a value over a size limit, at this path of what was given: nothing in the expression. */
    oversized?: string
}

/** A message, with what names it where Grant wrote it. */
export type Written = string | { message: string; words?: Words | undefined }

export function issue(code: string, written: Written, range?: Issue['range']): Issue {
    const { message, words } = typeof written === 'string' ? { message: written, words: undefined } : written

    return { code, severity: 'error', message, ...(words && { words }), ...(range ? { range } : {}) }
}

/** Thrown inside engines and turned into an Issue at the API boundary. */
export class ExpressionError extends Error {
    readonly code: string
    wasAllowed?: true
    /** Of an Issue's `together`. Whoever acts on it goes by this, never by the words of the message. */
    declare together?: true
    /** Of an Issue's `oversized`. */
    declare oversized?: string
    /** Why the engine refused what was written, in its words: one short line. */
    reason?: string
    /** Of an Issue's `words`. */
    words?: Words

    constructor(code: string, written: Written) {
        const { message, words } =
            typeof written === 'string' ? { message: written, words: undefined } : written

        super(message)
        if (words) this.words = words
        this.name = 'ExpressionError'
        this.code = code
    }
}
