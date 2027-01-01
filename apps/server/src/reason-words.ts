// SPDX-License-Identifier: Apache-2.0
// A stored reason of a run in the language of a channel. A sentence is said in that language only where the
// whole of it can be, else it stays as it was stored: a card is never held back for its words.

import type { ReasonWording } from '@grantgate/core'
import { type Quoted, SAYINGS, type Saying, type Words } from '@grantgate/words'
import th from '@grantgate/words/th' with { type: 'json' }
import { IntlMessageFormat } from 'intl-messageformat'

type Time = (instant: string) => string

const sayings: Record<string, Saying> = SAYINGS

/** The Thai of one field of a saying. */
function thai(id: string, field: string) {
    let node: unknown = th
    for (const name of [...id.split('.'), field]) {
        if (typeof node !== 'object' || node === null || !Object.hasOwn(node, name)) return undefined
        node = (node as Record<string, unknown>)[name]
    }

    return typeof node === 'string' ? node : undefined
}

/** A list as Thai writes it between names that are not Thai, which want a space on each side of "and". */
const list = (names: string[]) =>
    new Intl.ListFormat('th')
        .formatToParts(names)
        .map(({ type, value }) => (type === 'literal' && value.trim() ? ` ${value.trim()} ` : value))
        .join('')

/** A parameter as the Thai sentence holds it, or undefined where it is not what the saying takes. */
function written(kind: Saying['params'][string], value: unknown, time: Time) {
    if (kind === 'list')
        return Array.isArray(value) && value.every((each) => typeof each === 'string')
            ? list(value)
            : undefined
    if (kind === 'number') return typeof value === 'number' ? value : undefined
    if (typeof value !== 'string') return undefined
    if (kind === 'time') return Number.isNaN(Date.parse(value)) ? undefined : time(value)
    // A word this version does not list would be said as the sentence for "other".
    if (typeof kind !== 'string' && !kind.includes(value)) return undefined

    return value
}

/** One sentence, or undefined where Thai has no whole one for it. */
function sentence(words: Partial<Words>, field: string, time: Time) {
    const { id, params = {} } = words
    // What is stored may be anything: a hand edit, or a damaged row.
    if (typeof id !== 'string' || !Object.hasOwn(sayings, id)) return undefined

    try {
        const message = thai(id, field)
        if (message === undefined) return undefined

        const values: Record<string, string | number> = {}
        for (const [name, kind] of Object.entries((sayings[id] as Saying).params)) {
            const value = written(kind, params[name], time)
            if (value === undefined) return undefined
            values[name] = value
        }

        return String(new IntlMessageFormat(message, 'th', undefined, { ignoreTag: true }).format(values))
    } catch {
        return undefined
    }
}

/** The sentences one field of the stored text joins, in Thai, or the stored text where not all can be. */
function field(words: unknown, name: 'message' | 'hint', english: string, time: Time) {
    // What is stored may be of another shape: a hand edit, or a later version's.
    const read = typeof words === 'object' && words !== null ? words : {}
    const parts: unknown = 'id' in read ? [read] : (read as Record<string, unknown>)[name]
    if (!Array.isArray(parts)) return english

    const said = parts.map((part: Partial<Words & Quoted>) =>
        typeof part?.english === 'string'
            ? { text: part.english, quoted: true }
            : { text: sentence(part ?? {}, name, time), quoted: false }
    )
    // Somebody else's English alone is no Thai, and the stored text says it better than its parts.
    if (said.some(({ text }) => text === undefined) || said.every(({ quoted }) => quoted)) return english

    return said.map(({ text }) => text).join(' ')
}

export const reasonWording: ReasonWording = (error, locale, time) => {
    const stored = { message: error.message, hint: error.hint }
    if (locale !== 'th') return stored

    // A card is never held back for its words, whatever they turn out to be.
    try {
        const { message, hint } = stored

        return {
            message: field(error.words, 'message', message, time),
            hint: hint === undefined ? undefined : field(error.words, 'hint', hint, time)
        }
    } catch {
        return stored
    }
}
