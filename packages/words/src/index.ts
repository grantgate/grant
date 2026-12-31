// SPDX-License-Identifier: Apache-2.0
// What Grant says to a person, by id. The English stays where it is written; whoever writes a sentence gives
// it the id and the parameters beside it, so that a page can say it in another language.

import { SAYINGS } from './sayings.ts'

export { collections, documentTypes } from './sayings.ts'
export { SAYINGS }

/** A part of a saying, named as the field of the answer that carries it. */
export type Field = 'title' | 'detail' | 'hint' | 'message' | 'reason'

/**
 * What a parameter holds. A list of words is a closed set: the parameter is one of them. A quoted one is a
 * sentence of the server's own, shown as it is written: it is English in every language.
 */
export type Kind = 'string' | 'number' | 'list' | 'time' | 'quoted' | readonly string[]

export interface Saying {
    readonly fields: readonly Field[]
    readonly params: Readonly<Record<string, Kind>>
}

export type Id = keyof typeof SAYINGS

type Value<K> = K extends 'number'
    ? number
    : K extends 'list'
      ? string[]
      : K extends readonly (infer One)[]
        ? One
        : string

type Params<I extends Id> = (typeof SAYINGS)[I]['params']

export type ParamsOf<I extends Id> = { [P in keyof Params<I>]: Value<Params<I>[P]> }

export type TextOf<I extends Id> = Record<(typeof SAYINGS)[I]['fields'][number], string>

/** A saying as an answer names it, beside its English. */
export interface Words {
    id: string
    params?: Record<string, string | number | string[]>
}

/** A sentence of a joined string with no id: somebody else's, to be shown as it was written. */
export interface Quoted {
    english: string
}

/** A string that joins several sentences names each of them, so that each is said whole. */
export interface Joined {
    message?: (Words | Quoted)[]
    hint?: (Words | Quoted)[]
}

/** A sentence of a string, or several of them, with what names them where Grant wrote them. */
export interface Sentence {
    message?: string | undefined
    hint?: string | undefined
    words?: Words | Joined | undefined
}

/**
 * The sentences as one message and one hint, naming each: by its id, or as its English where it has none. A
 * string with no id at all has no list, as its English says all there is.
 */
export function joined(messages: Sentence[], hints: Sentence[]) {
    const named = (field: 'message' | 'hint', sentences: Sentence[]) => {
        const parts = sentences.flatMap(({ words, [field]: english }): (Words | Quoted)[] => {
            if (words && !('id' in words) && words[field]) return words[field]
            if (words && 'id' in words && says(words, field)) return [words]

            return english === undefined ? [] : [{ english }]
        })

        return parts.some((part) => 'id' in part) ? parts : undefined
    }
    const message = named('message', messages)
    const hint = named('hint', hints)

    return {
        message: messages.map((each) => each.message).join(' '),
        hint: hints.map((each) => each.hint).join(' '),
        ...((message || hint) && { words: { ...(message && { message }), ...(hint && { hint }) } })
    }
}

/** Whether a saying has a sentence for a field. */
export const says = (words: Words | undefined, field: Field) =>
    !!words &&
    Object.hasOwn(SAYINGS, words.id) &&
    (SAYINGS[words.id as Id].fields as readonly Field[]).includes(field)

/** What said() takes beside the id: the English, and the parameters where the saying has any. */
export type Answer<I extends Id> = TextOf<I> &
    (keyof Params<I> extends never ? { params?: never } : { params: ParamsOf<I> })

/**
 * A sentence, or the sentences that belong together, with their id. A parameter is what the English holds, after
 * whatever was done to it there: redacted and cut. It is never a secret, nor a part of a sentence.
 */
export function said<I extends Id>(id: I, answer: NoInfer<Answer<I>>): TextOf<I> & { words: Words } {
    const { params, ...text } = answer as TextOf<I> & Pick<Words, 'params'>

    return { ...(text as TextOf<I>), words: { id, ...(params && { params }) } }
}
