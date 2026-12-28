// SPDX-License-Identifier: Apache-2.0
// The dashboard's own error words and hints, said in the language shown now.

import type { TOptions } from 'i18next'
import type { ErrorTerms } from './error-words.ts'
import { i18n } from './i18n.ts'

/** The sentence of error terms, in the namespace they live in. */
export function termsWord(terms: ErrorTerms): string {
    if (terms.ns === 'build') return i18n.getFixedT(null, 'build')(terms.key, terms.values as TOptions)

    return i18n.getFixedT(null, 'errors')(terms.key, terms.values as TOptions)
}

/** What follows the sentence of error terms, where there is one. */
export function termsHint(terms: ErrorTerms): string | undefined {
    if (terms.ns === 'build' || !terms.hintKey) return undefined

    return i18n.getFixedT(null, 'errors')(terms.hintKey, terms.hintValues as TOptions)
}

/** What an error says: our own words where it carries them, else the message it has. */
export function errorWord(error: unknown): string | undefined {
    const { message, terms } = (error ?? {}) as { message?: string; terms?: ErrorTerms }

    return terms ? termsWord(terms) : message
}

/** What an error says to do, where it says: our own words first, else the hint it has. */
export function errorHint(error: unknown): string | undefined {
    const { hint, terms } = (error ?? {}) as { hint?: string; terms?: ErrorTerms }

    return (terms && termsHint(terms)) ?? hint
}

/** What went wrong and, where known, what to do about it. */
export function whyText(error: unknown): string {
    return [errorWord(error), errorHint(error)].filter(Boolean).join(' ')
}
