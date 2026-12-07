// SPDX-License-Identifier: Apache-2.0
// Diagnostics shared by the CEL and template engines (.plan/07 §8.2, §11.7).

export interface Issue {
    /** EXP-* or TPL-* */
    code: string
    severity: 'error' | 'warning'
    message: string
    range?: { start: number; end: number }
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

    constructor(code: string, message: string) {
        super(message)
        this.name = 'ExpressionError'
        this.code = code
    }
}
