// SPDX-License-Identifier: Apache-2.0
// A finding put together from several sentences: the English is composed as it is written, and each sentence
// of it is named, so that a page can say them one after another in another language.

import type { Issue } from '@grantgate/expression'
import type { Joined, Words } from '@grantgate/words'

export interface Told {
    message: string
    words: Words[]
}

/** One sentence, as said() answers it. */
export const piece = ({ message, words }: { message: string; words: Words }): Told => ({
    message,
    words: [words]
})

export const nothing: Told = { message: '', words: [] }

/** A template whose holes are sentences, or text that only joins them or ends one. */
export function told(strings: TemplateStringsArray, ...holes: Array<Told | string>): Told {
    const texts = holes.map((hole) => (typeof hole === 'string' ? hole : hole.message))

    return {
        message: strings.reduce((out, text, at) => `${out}${texts[at - 1]}${text}`),
        words: holes.flatMap((hole) => (typeof hole === 'string' ? [] : hole.words))
    }
}

/** As a finding holds it. */
export const worded = ({ message, words }: Told): { message: string; words: Words | Joined } => ({
    message,
    words: words.length === 1 ? (words[0] as Words) : { message: words }
})

/** What a check of names finds, before it has a place. */
export type Found = Pick<Issue, 'code' | 'severity' | 'message'> & { words?: Words | Joined }

/** An engine's finding, or one like it, whose words may by then name several sentences. */
export type Finding = Omit<Issue, 'words'> & Pick<Found, 'words'>
