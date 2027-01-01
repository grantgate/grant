// SPDX-License-Identifier: Apache-2.0
// What the server says, in the language of the page. In English its own text is shown. In another language the
// sentence its id names is, or else the server's English, marked as English.

import { type Joined, type Quoted, SAYINGS, type Saying, type Words } from '@grantgate/words'
import { IntlMessageFormat } from 'intl-messageformat'
import { currentLocale, i18n } from './i18n.ts'
import { timeText } from './pages/shown.ts'

export interface Shown {
    text: string
    /** Set where the English stands in a page of another language. */
    lang: 'en' | undefined
    /** What closes it where it is a title with more after it on the line: Thai has no full stop. */
    stop: '.' | ''
    /** The sentences of `text`, where somebody else's English stands among this language's. */
    parts?: Array<Pick<Shown, 'text' | 'lang'>>
}

/** A list as Thai writes it between names that are not Thai, which want a space on each side of "and". */
export const list = (names: string[], locale: string) =>
    new Intl.ListFormat(locale)
        .formatToParts(names)
        .map(({ type, value }) => (type === 'literal' && value.trim() ? ` ${value.trim()} ` : value))
        .join('')

/** A parameter as the sentence of a language holds it. */
function written(name: string, value: string | number | string[], locale: string) {
    if (Array.isArray(value)) return list(value, locale)

    // The registry calls a time, and only a time, what ends in At.
    return name.endsWith('At') ? timeText(String(value)) : value
}

/**
 * Whether each parameter that chooses between words is one the registry lists. A newer server, or an older page,
 * has others, and the sentence for "other" would say something else.
 */
function known({ id, params = {} }: Words) {
    const saying = (SAYINGS as Record<string, Saying>)[id]

    return Object.entries(saying?.params ?? {}).every(
        ([name, kind]) => typeof kind === 'string' || kind.includes(String(params?.[name]))
    )
}

/** One field of a saying, or undefined where this language has no whole sentence for it. */
function translated(words: Words, field: string, locale: string): string | undefined {
    const { id, params = {} } = words
    const message: unknown = i18n.getResource(locale, 'words', `${id}.${field}`)
    if (typeof message !== 'string' || !known(words)) return undefined

    try {
        const values = Object.fromEntries(
            Object.entries(params).map(([name, value]) => [name, written(name, value, locale)])
        )

        return String(new IntlMessageFormat(message, locale, undefined, { ignoreTag: true }).format(values))
    } catch {
        // A server that sends less than the sentence names, or what no time can be read from.
        return undefined
    }
}

/** A sentence of a list: in this language by its id, or the English it quotes. */
function partShown(
    part: Words | Quoted,
    field: string,
    locale: string
): Pick<Shown, 'text' | 'lang'> | undefined {
    // Another server may send what this page cannot read.
    const given = (part ?? {}) as Partial<Words & Quoted>
    if (typeof given.english === 'string') return { text: given.english, lang: 'en' }
    const text = given.id === undefined ? undefined : translated(given as Words, field, locale)

    return text === undefined ? undefined : { text, lang: undefined }
}

/** `text` in parts, where a parameter of it is quoted: that one is English, the rest the page's language. */
function apart({ id, params = {} }: Words, text: string): Shown['parts'] {
    const saying = (SAYINGS as Record<string, Saying>)[id]
    const [name] = Object.entries(saying?.params ?? {}).find(([, kind]) => kind === 'quoted') ?? []
    const english = name === undefined ? '' : String(params[name])
    const at = english ? text.indexOf(english) : -1
    if (at < 0) return undefined

    return [
        { text: text.slice(0, at).trim(), lang: undefined },
        { text: english, lang: 'en' as const },
        { text: text.slice(at + english.length).trim(), lang: undefined }
    ].filter((part) => part.text)
}

/** A field of an answer as the page shows it: `english` is that field as the server sent it. */
export function shownWords(words: Words | Joined | undefined, field: string, english: string): Shown {
    const locale = currentLocale()
    if (locale === 'en') return { text: english, lang: undefined, stop: '.' }

    // A string that joins several sentences names each of them, and is said only where each can be, and
    // something of it is in this language.
    const read = typeof words === 'object' && words !== null ? words : undefined
    const list = read && ('id' in read ? [read] : read[field as keyof Joined])
    const parts = Array.isArray(list) ? list.map((part) => partShown(part, field, locale)) : []
    const whole =
        parts.every((part) => part !== undefined) && parts.some((part) => !part.lang) ? parts : undefined
    if (!whole) return { text: english, lang: 'en', stop: '.' }

    const text = whole.map((part) => part.text).join(' ')
    const mixed = whole.some((part) => part.lang)

    const quoting = read && 'id' in read ? apart(read, text) : undefined
    const sentences = quoting ?? (mixed ? whole : undefined)

    return { text, lang: undefined, stop: '', ...(sentences && { parts: sentences }) }
}

/**
 * A message and what to do about it kept as one string, as a connection's check is: in this language where each
 * sentence of both is.
 */
export function shownCheck(words: Words | Joined | undefined, english: string): Omit<Shown, 'stop'> {
    const locale = currentLocale()
    if (locale === 'en') return { text: english, lang: undefined }

    // What is stored may be of another shape: a hand edit, or a later server's.
    const read = typeof words === 'object' && words !== null ? words : undefined
    const named: unknown = !read ? [] : 'id' in read ? [read] : (read.message ?? [])
    const advice: unknown = read && !('id' in read) ? (read.hint ?? []) : []
    if (!Array.isArray(named) || !Array.isArray(advice)) return { text: english, lang: 'en' }

    const said = [
        ...named.map((part) => ({ part, shown: partShown(part, 'message', locale) })),
        ...advice.map((part) => ({ part, shown: partShown(part, 'hint', locale) }))
    ]
    const parts = said.map(({ shown }) => shown)
    const whole =
        parts.every((part) => part !== undefined) && parts.some((part) => !part.lang) ? parts : undefined
    if (!whole) return { text: english, lang: 'en' }

    const text = whole.map((part) => part.text).join(' ')
    // Somebody else's English is marked, whether a sentence of its own or quoted inside one of ours.
    const sentences = whole.flatMap(
        (shown, at) => (!shown.lang && apart(said[at]?.part, shown.text)) || [shown]
    )

    return { text, lang: undefined, ...(sentences.some((part) => part.lang) && { parts: sentences }) }
}

/** A string that joins several sentences: in this language only where each of them is. */
export function shownSentences(words: Words[] | undefined, english: string): Omit<Shown, 'stop'> {
    const locale = currentLocale()
    if (locale === 'en') return { text: english, lang: undefined }

    const texts = Array.isArray(words) ? words.map((each) => translated(each ?? {}, 'message', locale)) : []

    return texts.length && texts.every((text) => text !== undefined)
        ? { text: texts.join(' '), lang: undefined }
        : { text: english, lang: 'en' }
}

/** A title and what follows it as one string, for where only a string goes. */
export function titleAndDetail(said: { title: string; detail: string; words?: Words | undefined }) {
    const title = shownWords(said.words, 'title', said.title)
    const detail = shownWords(said.words, 'detail', said.detail)

    return { text: `${title.text}${title.stop} ${detail.text}`, lang: detail.lang }
}
