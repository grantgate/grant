// SPDX-License-Identifier: Apache-2.0
// The dashboard's own error words and hints, said in the language shown now.

import { type Joined, says, type Words } from '@grantgate/words'
import type { TOptions } from 'i18next'
import { ApiError } from './api.ts'
import type { ErrorTerms } from './error-words.ts'
import { i18n } from './i18n.ts'
import { shownWords } from './server-words.ts'

/** The sentence of error terms, in the namespace they live in. */
export function termsWord(terms: ErrorTerms): string {
    if (terms.ns === 'build') return i18n.getFixedT(null, 'build')(terms.key, terms.values as TOptions)
    if (terms.ns === 'settings') return i18n.getFixedT(null, 'settings')(terms.key, terms.values as TOptions)

    return i18n.getFixedT(null, 'errors')(terms.key, terms.values as TOptions)
}

/** What follows the sentence of error terms, where there is one. */
export function termsHint(terms: ErrorTerms): string | undefined {
    if (terms.ns === 'build' || terms.ns === 'settings' || !terms.hintKey) return undefined

    return i18n.getFixedT(null, 'errors')(terms.hintKey, terms.hintValues as TOptions)
}

/** A field of a refusal that the server wrote, in the language shown; undefined for every other error. */
function refused(error: unknown, field: 'detail' | 'hint', english: string | undefined) {
    // The dashboard writes some errors of this class itself: with words of its own, or without a status.
    if (!(error instanceof ApiError) || error.terms || error.status < 400 || !english) return undefined

    const words = error.body.words as Words | Joined | undefined
    // A connector names its sentence as a message, which a refusal carries as its detail.
    const named: 'message' | typeof field =
        field === 'detail' && typeof words === 'object' && words && isMessage(words) ? 'message' : field

    return { ...shownWords(words, named, english), field: named }
}

/** Whether what is named is a message and no detail. */
const isMessage = (words: Words | Joined) =>
    'id' in words ? says(words, 'message') && !says(words, 'detail') : words.message !== undefined

/** What an error says: our own words where it carries them, else the message it has. */
export function errorWord(error: unknown): string | undefined {
    const { message, terms } = (error ?? {}) as { message?: string; terms?: ErrorTerms }

    return terms ? termsWord(terms) : (refused(error, 'detail', message)?.text ?? message)
}

/** The language of what an error says, where it is not the page's. */
export function errorLang(error: unknown): 'en' | undefined {
    const { message, lang } = (error ?? {}) as { message?: string; lang?: 'en' }

    return lang ?? refused(error, 'detail', message)?.lang
}

/** The refusal to draw in parts, where somebody else's English stands inside this language's sentence. */
export function errorQuoting(
    error: unknown
): { words: unknown; field: 'message' | 'detail'; english: string } | undefined {
    const { message } = (error ?? {}) as { message?: string }
    const said = refused(error, 'detail', message)
    if (!said?.parts) return undefined

    const field = said.field === 'message' ? 'message' : 'detail'

    return { words: (error as ApiError).body.words, field, english: message as string }
}

/** What an error says to do, where it says: our own words first, else the hint it has. */
export function errorHint(error: unknown): string | undefined {
    const { hint, terms } = (error ?? {}) as { hint?: string; terms?: ErrorTerms }

    return (terms && termsHint(terms)) ?? refused(error, 'hint', hint)?.text ?? hint
}

/** The language of what it says to do, where it is not the page's: a hint may have words where a detail has none. */
export function errorHintLang(error: unknown): 'en' | undefined {
    const { hint, terms, hintLang } = (error ?? {}) as { hint?: string; terms?: ErrorTerms; hintLang?: 'en' }
    if (terms && termsHint(terms) !== undefined) return undefined

    return hintLang ?? refused(error, 'hint', hint)?.lang
}

/** What went wrong and, where known, what to do about it. */
export function whyText(error: unknown): string {
    return [errorWord(error), errorHint(error)].filter(Boolean).join(' ')
}
