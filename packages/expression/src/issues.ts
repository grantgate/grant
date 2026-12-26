// SPDX-License-Identifier: Apache-2.0
// Diagnostics shared by the CEL and template engines (.plan/07 §8.2, §11.7).

export interface Issue {
    /** EXP-* or TPL-* */
    code: string
    severity: 'error' | 'warning'
    message: string
    range?: { start: number; end: number }
    /** Refused, though a published document can hold it: an export or import only warns of it. */
    wasAllowed?: true
    /** Refused for what all the conditions of one unit of work take together, not for anything in itself. */
    together?: true
    /** Refused for a value over a size limit, at this path of what was given: nothing in the expression. */
    oversized?: string
}

export const issue = (code: string, message: string, range?: Issue['range']): Issue => ({
    code,
    severity: 'error',
    message,
    ...(range ? { range } : {})
})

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

    constructor(code: string, message: string) {
        super(message)
        this.name = 'ExpressionError'
        this.code = code
    }
}
