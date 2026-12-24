// SPDX-License-Identifier: Apache-2.0
// What is kept of a target's answer (.plan/11 §18.2): the run reference and links its JSON Pointers name.
// The answer is untrusted and may echo the request back, so no value holding anything sent is kept.

import { decodings, isEncoded } from './url.ts'

const MAX_REF = 200
const MAX_URL = 2000
/** What a database cannot store or a reader cannot see: controls, formats, lone surrogates, separators. */
export const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u

/** What an action asks to keep of an answer, as JSON Pointers into it. */
export interface Asked {
    runRef?: { pointer: string; urlPointer?: string }
    links: { label: string; pointer: string }[]
}

/** RFC 6901: own properties and array indexes only. */
function atPointer(document: unknown, pointer: string): unknown {
    let node = document

    for (const token of pointer.split('/').slice(1)) {
        const key = token.replaceAll('~1', '/').replaceAll('~0', '~')

        if (typeof node !== 'object' || node === null || !Object.hasOwn(node, key)) return undefined
        if (Array.isArray(node) && !/^(?:0|[1-9]\d*)$/.test(key)) return undefined

        node = (node as Record<string, unknown>)[key]
    }

    return node
}

function reference(value: unknown): string | undefined {
    const text = Number.isSafeInteger(value) ? String(value) : value

    return typeof text === 'string' && text.trim() !== '' && text.length <= MAX_REF && !HIDDEN.test(text)
        ? text
        : undefined
}

/** https, or http to the origin of an http base URL; no user or password. */
function link(value: unknown, base: URL): string | undefined {
    // A URL parser drops tabs and line breaks, trims spaces and turns `\` into `/`: all refused.
    if (typeof value !== 'string' || value.length > MAX_URL || /[\s\\]/.test(value)) return undefined
    if (HIDDEN.test(value) || !URL.canParse(value)) return undefined

    const url = new URL(value)
    const allowed = url.protocol === 'https:' || (base.protocol === 'http:' && url.origin === base.origin)

    return allowed && !url.username && !url.password && url.href.length <= MAX_URL ? url.href : undefined
}

/** As a JSON string writes it: `\/`, `\"`, `\\` and `\uXXXX`. */
const unescaped = (text: string) =>
    text.replace(/\\(?:u([0-9a-f]{4})|(["\\/]))/gi, (_, hex: string | undefined, char: string) =>
        hex ? String.fromCharCode(Number.parseInt(hex, 16)) : char
    )

/**
 * What honest software could have made of a text: each depth of percent-encoding, a JSON string's escapes
 * undone, without case, with `+` for a space and `\\` for `/`. Both sides of the echo check are read so.
 */
const readings = (text: string) =>
    decodings(text)
        .flatMap((each) => [each, unescaped(each)])
        .map((each) => each.replaceAll('+', ' ').replaceAll('\\', '/').toLowerCase())

/** A value that was sent, also as a host name would carry it (punycode). */
function formsOf(value: string): string[] {
    if (/[/\\?#@:]/.test(value) || !URL.canParse(`https://${value}`)) return [value]

    return [value, new URL(`https://${value}`).host]
}

export function keptOf(
    body: string,
    { runRef, links }: Asked,
    base: URL,
    /** Secrets, the run token and what was made from them. */
    sent: readonly string[]
) {
    let document: unknown

    try {
        document = JSON.parse(body)
    } catch {
        // Not JSON: every pointer finds nothing.
    }

    const needles = [...new Set(sent.flatMap(formsOf).flatMap(readings))]
    // The connection's own origin is in every address of the target: it echoes nothing.
    const beyond = (value: string) => {
        const [origin = ''] = /^https?:\/\/[^/?#\\@]+(?=[/?#]|$)/i.exec(value) ?? []

        return URL.canParse(origin) && new URL(origin).origin === base.origin
            ? value.slice(origin.length)
            : value
    }
    // What is still encoded after every layer cannot be checked, so it counts as an echo.
    const echoes = (value: string) =>
        isEncoded(decodings(value).at(-1) ?? '') ||
        readings(beyond(value)).some((form) => needles.some((needle) => form.includes(needle)))
    const missing: string[] = []
    const take = (name: string, pointer: string, read: (value: unknown) => string | undefined) => {
        const written = atPointer(document, pointer)
        const value = read(written)

        // As the answer wrote it and as it would be kept: a URL parser rewrites some of it.
        if (value !== undefined && !echoes(String(written)) && !echoes(value)) return value

        missing.push(name)
        return undefined
    }
    const address = (value: unknown) => link(value, base)
    const id = runRef && take('runRef', runRef.pointer, reference)
    const url = runRef?.urlPointer ? take('runRef.urlPointer', runRef.urlPointer, address) : undefined
    const kept = links.flatMap(({ label, pointer }, index) => {
        const found = take(`links[${index}]`, pointer, address)

        return found ? [{ label, url: found }] : []
    })

    return { id, url, links: kept, missing }
}
