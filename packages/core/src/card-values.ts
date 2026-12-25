// SPDX-License-Identifier: Apache-2.0
// What of an announced or reported value a chat card may carry (.plan/13 §16.2). A release's link and fields
// are whatever a build sent, and a card puts them in front of everyone in a channel. Only the credentials
// `redactSecrets` knows, and a user name or password written into a link, are found. A route is judged by the
// values as they were announced: this is for what is shown.
//
// Not found: a password written with a raw `/ \ ? # & ,` or a quote is not always seen, nor is what was
// percent-encoded more than three times over. Of two keys of an object that are hidden to the same text, one is
// left.

import { redactSecrets } from './redact.ts'
import type { FieldValue } from './release-type.ts'

/** The WHATWG parser that Node, Workers and browsers all have; core takes the types of none of them. */
const { URL } = globalThis as unknown as {
    URL: new (url: string) => { username: string; password: string }
}

/** A scheme and its colon, taken from where its run of characters starts: where a link may begin. */
const SCHEME = /(?<![a-z0-9+.-])[0-9+.-]*([a-z][a-z0-9+.-]*):/gi
/** After these a browser finds a host behind any number of slashes, none included. */
const SPECIAL = new Set(['http', 'https', 'ws', 'wss', 'ftp'])
/**
 * What ends the host part of a link here. It is more than a parser ends it at, so that what follows a host in a
 * query or a list, as an address does in `?next=…&hint=a@b`, is not read into it.
 */
const ENDS = /[/\\?#&,\s]/
/** What an `@` stands before in the name of an image, where it parts no user from a host. */
const DIGEST = String.raw`(?:sha(?:1|256|384|512)|blake3):[0-9a-f]{6,}`
const AT_DIGEST = new RegExp(`^${DIGEST}`, 'i')
/** A password with one of those in it, told from a port by not being a number. */
const PARTED_PASSWORD = new RegExp(
    String.raw`^[a-z][a-z0-9+.-]*://[^\s/\\?#&,:@"']*:(?!\d*(?:[/\\?#&,]|$))[^\s@]*[/\\?#&,][^\s@]*@(?!${DIGEST})[^\s/\\?#@]`,
    'i'
)

interface Start {
    at: number
    /** Past the colon. */
    after: number
    scheme: string
}

const linkStarts = (text: string): Start[] =>
    Array.from(text.matchAll(SCHEME), (match) => {
        const after = match.index + match[0].length
        const scheme = match[1] as string

        return { at: after - scheme.length - 1, after, scheme: scheme.toLowerCase() }
    })

/** Whether the link that starts there has a user name or a password before its host. */
function namesUser(text: string, { at, after, scheme }: Start) {
    const slashes = (SPECIAL.has(scheme) ? /^[/\\]*/ : /^\/\//).exec(text.slice(after))
    if (!slashes) return false

    const rest = text.slice(after + slashes[0].length)
    // A quote ends it only where one opened the link.
    const quote = /["'`]/.test(text[at - 1] ?? '') ? rest.indexOf(text[at - 1] as string) : -1
    const end = rest.search(ENDS)
    const host = rest.slice(0, Math.min(...[end, quote, rest.length].filter((index) => index >= 0)))

    for (let sign = host.indexOf('@'); sign >= 0; sign = host.indexOf('@', sign + 1)) {
        if (!AT_DIGEST.test(host.slice(sign + 1))) return true
    }

    return PARTED_PASSWORD.test(text.slice(at))
}

const showsUser = (text: string) => linkStarts(text).some((start) => namesUser(text, start))

/** A word as it is written, `\/` of JSON as `/`, and as it reads after each of three rounds of decoding. */
function layersOf(word: string) {
    const unslashed = (text: string) => text.replaceAll('\\/', '/')
    const layers = [unslashed(word)]

    for (let round = 0; round < 3; round++) {
        const decoded = (layers[round] as string).replace(/%([0-9a-f]{2})/gi, (_, hex) =>
            String.fromCharCode(Number.parseInt(hex, 16))
        )
        layers.push(unslashed(decoded))
    }

    return layers
}

const holdsUser = (word: string) => /[@%]/.test(word) && layersOf(word).some(showsUser)

/**
 * A word with its link hidden when one has a user in it: from where the link starts, when that shows as it is
 * written and nothing before it holds one too; else the whole word.
 */
function hidden(word: string) {
    if (!holdsUser(word)) return word

    const written = layersOf(word)[0] as string
    const start = linkStarts(word)[0]?.at
    const cut = start !== undefined && showsUser(written) && !holdsUser(word.slice(0, start))

    return `${cut ? word.slice(0, start) : ''}[REDACTED:link]`
}

/**
 * A text as it may be shown: a link that holds a user name or a password is hidden up to the next white space,
 * and then the credentials `redactSecrets` knows.
 */
export const cardText = (text: string): string => redactSecrets(text.replace(/\S+/g, hidden))

/** A link a card may carry: an address with no user name, password or credential in it. Else null. */
export function cardLink(url: string | null): string | null {
    if (url === null) return null
    // As the parser reads it: it drops these wherever they are.
    const read = url.replace(/[\t\n\r]/g, '')
    if (cardText(read) !== read) return null

    try {
        // The parser says what a browser would do with it.
        const { username, password } = new URL(url)

        return username || password ? null : url
    } catch {
        return null
    }
}

/** An announced value as it may be shown: every text in it, the keys of its objects included. */
export function cardValue(value: FieldValue): FieldValue {
    if (typeof value === 'string') return cardText(value)

    if (Array.isArray(value)) return value.map(cardValue)

    if (value !== null && typeof value === 'object')
        return Object.fromEntries(
            Object.entries(value).map(([key, item]) => [cardText(key), cardValue(item)])
        )

    return value
}
