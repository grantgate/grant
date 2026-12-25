// SPDX-License-Identifier: Apache-2.0
// Card text (.plan/08 §5, §12.1): markdown-lite from the builder's own words, plain text from every
// interpolated value, and grapheme-aware truncation so Thai vowels and tone marks are never cut apart.

import type { Inline, RichText } from './types.ts'

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

export const graphemes = (text: string): string[] =>
    Array.from(segmenter.segment(text), (part) => part.segment)

export const graphemeLength = (text: string): number => graphemes(text).length

/** At most `limit` graphemes, ending in `…` when cut. */
export function truncate(text: string, limit: number): { text: string; cut: boolean } {
    const parts = graphemes(text)

    return parts.length <= limit
        ? { text, cut: false }
        : {
              text: `${parts
                  .slice(0, Math.max(0, limit - 1))
                  .join('')
                  .trimEnd()}…`,
              cut: true
          }
}

/** `text` in at most `limit` characters as a reader counts them, the middle of a longer one left out. */
export function elide(text: string, limit: number): string {
    const parts = graphemes(text)

    if (parts.length <= limit) return text

    const tail = Math.floor((limit - 1) / 2)
    const head = parts.slice(0, limit - 1 - tail).join('')

    return `${head.trimEnd()}…${parts
        .slice(parts.length - tail)
        .join('')
        .trimStart()}`
}

/**
 * What is not seen, yet changes how a text reads or what it is once copied: controls other than a tab and a
 * line break, format characters such as bidirectional overrides and zero-width spaces, and lone surrogates.
 * Kept are a joiner between two characters past ASCII, which is part of a Persian or Indic word or of an emoji,
 * and the Arabic and Syriac format characters that are drawn.
 */
const HIDDEN =
    /(?![\t\n\r\u0600-\u0605\u06DD\u070F\u0890\u0891\u08E2]|(?<=\P{ASCII})[\u200C\u200D](?=\P{ASCII}))[\p{Cc}\p{Cf}\p{Cs}]/gu

/** An interpolated value as shown on a card: nothing in it that is not seen. */
export const sanitizeValue = (text: string): string =>
    // A separator of lines or paragraphs parts words: it becomes a space.
    text.replace(/[\u2028\u2029]/g, ' ').replace(HIDDEN, '')

/** A run of template output: the builder's literal text, or a value that must stay plain. */
export interface Piece {
    text: string
    value: boolean
}

interface Char {
    c: string
    /** From an interpolated value: never markup. */
    v: boolean
}

const HTTPS_URL = /^https:\/\/[^\s<>"]+$/i

/** Literal text that holds a whole https origin, closed by `/`, `?` or `#`: the host is the builder's. */
export const WRITTEN_ORIGIN = /^https:\/\/[^/?#\s{}]+[/?#]/i

/**
 * A URL from the builder's text and interpolated values, or undefined (D-08.23). Either the whole URL is
 * one value (a URL field), or the builder writes the scheme and host and every value after them is
 * percent-encoded, so a value can never move a link to another host, path or query. Only https.
 */
export function safeUrl(pieces: readonly Piece[]): string | undefined {
    const parts = pieces.filter((piece) => piece.text !== '')
    let url: string

    if (parts.length === 1 && parts[0]?.value) {
        url = parts[0].text.trim()
    } else if (parts.every((piece) => !piece.value)) {
        url = parts
            .map((piece) => piece.text)
            .join('')
            .trim()
    } else if (!parts[0]?.value && WRITTEN_ORIGIN.test(parts[0]?.text.trimStart() ?? '')) {
        url = parts
            .map((piece) => (piece.value ? encodeURIComponent(piece.text) : piece.text))
            .join('')
            .trim()
    } else {
        return undefined
    }

    return HTTPS_URL.test(url) ? url : undefined
}

/** Consecutive characters of the same origin as pieces. */
const piecesOf = (chars: Char[]): Piece[] =>
    chars.reduce<Piece[]>((out, char) => {
        const last = out.at(-1)

        if (last && last.value === char.v) {
            last.text += char.c
        } else {
            out.push({ text: char.c, value: char.v })
        }

        return out
    }, [])

const isWordChar = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c)

/** The index of the next literal `marker` at or after `from`, or -1. */
function findMarker(chars: Char[], marker: string, from: number): number {
    for (let i = from; i <= chars.length - marker.length; i++) {
        if ([...marker].every((m, k) => chars[i + k]?.c === m && !chars[i + k]?.v)) {
            return i
        }
    }

    return -1
}

const textOf = (chars: Char[]) => chars.map((char) => char.c).join('')

function push(out: RichText, inline: Inline) {
    if (inline.text === '') {
        return
    }

    const last = out.at(-1)

    if (
        last &&
        last.bold === inline.bold &&
        last.italic === inline.italic &&
        last.code === inline.code &&
        last.href === inline.href
    ) {
        last.text += inline.text
    } else {
        out.push(inline)
    }
}

type Style = Omit<Inline, 'text'>

/**
 * Markdown-lite: **bold**, _italic_, `code` and [label](https://…). Markers count only in the builder's
 * own text; a value that contains `**` or `[x](y)` stays literal. Unpaired markers are plain text.
 */
function parse(chars: Char[], style: Style, out: RichText): void {
    let plain: Char[] = []
    const flush = () => {
        push(out, { text: textOf(plain), ...style })
        plain = []
    }

    for (let i = 0; i < chars.length; i++) {
        const char = chars[i] as Char

        if (char.v) {
            plain.push(char)
            continue
        }

        if (char.c === '`') {
            const end = findMarker(chars, '`', i + 1)

            if (end > i + 1) {
                flush()
                push(out, { text: textOf(chars.slice(i + 1, end)), ...style, code: true })
                i = end
                continue
            }
        }

        if (char.c === '*' && chars[i + 1]?.c === '*' && !chars[i + 1]?.v && !style.bold) {
            const end = findMarker(chars, '**', i + 2)

            if (end > i + 2) {
                flush()
                parse(chars.slice(i + 2, end), { ...style, bold: true }, out)
                i = end + 1
                continue
            }
        }

        // `_` opens only at a word start and closes only at a word end, so snake_case stays as written.
        if (char.c === '_' && !style.italic && !isWordChar(chars[i - 1]?.c) && chars[i + 1]?.c.trim()) {
            let end = findMarker(chars, '_', i + 1)

            while (end !== -1 && isWordChar(chars[end + 1]?.c)) {
                end = findMarker(chars, '_', end + 1)
            }

            if (end > i + 1) {
                flush()
                parse(chars.slice(i + 1, end), { ...style, italic: true }, out)
                i = end
                continue
            }
        }

        if (char.c === '[' && !style.href) {
            const close = findMarker(chars, '](', i + 1)
            const end = close === -1 ? -1 : findMarker(chars, ')', close + 2)

            if (close > i + 1 && end > close + 2) {
                const href = safeUrl(piecesOf(chars.slice(close + 2, end)))

                flush()

                // Only safe https links; anything else keeps its label as text and drops the target.
                if (href) {
                    parse(chars.slice(i + 1, close), { ...style, href }, out)
                } else {
                    parse(chars.slice(i + 1, close), style, out)
                }

                i = end
                continue
            }
        }

        plain.push(char)
    }

    flush()
}

export function richText(pieces: readonly Piece[]): RichText {
    const chars: Char[] = pieces.flatMap((piece) => Array.from(piece.text, (c) => ({ c, v: piece.value })))
    const out: RichText = []

    parse(chars, {}, out)
    return out
}

export const plain = (text: string): RichText => (text === '' ? [] : [{ text }])

export const plainText = (rich: RichText): string => rich.map((inline) => inline.text).join('')

/** Cuts rich text to `limit` graphemes, keeping styles, ending in `…`. */
export function truncateRich(rich: RichText, limit: number): { text: RichText; cut: boolean } {
    if (graphemeLength(plainText(rich)) <= limit) {
        return { text: rich, cut: false }
    }

    const out: RichText = []
    let left = limit - 1

    for (const inline of rich) {
        if (left <= 0) {
            break
        }

        const parts = graphemes(inline.text)

        out.push({ ...inline, text: parts.slice(0, left).join('') })
        left -= Math.min(left, parts.length)
    }

    const last = out.at(-1)

    if (last) {
        last.text = `${last.text.trimEnd()}…`
    } else {
        out.push({ text: '…' })
    }

    return { text: out, cut: true }
}
