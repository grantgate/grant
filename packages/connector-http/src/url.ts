// SPDX-License-Identifier: Apache-2.0
// Where a request goes (.plan/11 §18): the connection's base URL with the action's path appended. The path
// is appended, never resolved, so it cannot name a host, and what a server could still read as a way out of
// the base path is refused.

const RUN = /(?:%[0-9a-f]{2})+/gi
/** Whether a text still holds percent-encoding. */
export const isEncoded = (text: string) => /%[0-9a-f]{2}/i.test(text)
/** More layers than any server or proxy undoes. */
const MAX_LAYERS = 4

function isUtf8(run: string) {
    try {
        decodeURIComponent(run)
        return true
    } catch {
        return false
    }
}

/** One layer of percent-encoding undone; bytes that are not UTF-8 are read one by one. */
const undone = (text: string) =>
    text.replace(RUN, (run) =>
        isUtf8(run)
            ? decodeURIComponent(run)
            : run.replace(/%(..)/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    )

/** `text` as written, then after each layer of percent-encoding. For checking only, never for sending. */
export function decodings(text: string): string[] {
    const layers = [text]
    let next = undone(text)

    while (layers.length <= MAX_LAYERS && next !== layers.at(-1)) {
        layers.push(next)
        next = undone(next)
    }

    return layers
}

/**
 * One leading `/`, then RFC 3986 path and query characters only: nothing a URL parser drops (tabs, line
 * breaks), reads as `/` (a backslash), or takes as a fragment.
 */
const PATH = /^\/(?!\/)(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/?]|%[0-9A-Fa-f]{2})*$/

/** `.` and `..`, also before where a server may cut a segment off: `;`, `?`, `#` or a space. */
const DOT_SEGMENT = /^\.\.?(?:[;?#\s]|$)/

/** What NFKC must not make out of another character: a server that normalises would read another path. */
const SYNTAX = /[%./\\]/g

const syntaxIn = (text: string) => text.match(SYNTAX)?.length ?? 0

/** Whether no server could read this layer of a path as leading somewhere else. */
function staysPut(layer: string) {
    // Overlong forms and the like are not UTF-8, and some servers still read a dot or a slash in them.
    if (!(layer.match(RUN) ?? []).every(isUtf8)) return false

    // Some servers take a full-width dot, slash or percent sign for the plain one.
    const text = layer.normalize('NFKC')

    // `%u002e` is an old server's form of a dot.
    return (
        syntaxIn(text) === syntaxIn(layer) &&
        !/\p{Cc}|%u[0-9a-f]{4}/iu.test(text) &&
        !text.split(/[/\\]/).some((segment) => DOT_SEGMENT.test(segment.trim()))
    )
}

/** Whether no layer of a path's percent-encoding leads out of where it is put. */
function staysUnder(pathname: string): boolean {
    const layers = decodings(pathname)

    // Still encoded after every layer is refused too, rather than guessed at.
    return !isEncoded(layers.at(-1) ?? '') && layers.every(staysPut)
}

/** Scheme, `//`, a host and a path as they are written: nothing a URL parser would drop or rewrite. */
const BASE = /^https?:\/\/[^/\\?#%\s\p{Cc}\p{Cf}\p{Cs}]+(\/[^\\?#\s\p{Cc}\p{Cf}\p{Cs}]*)?$/iu

/**
 * The connection's base URL; undefined when `config.baseUrl` is not one, or is not where requests would
 * really go as written.
 */
export function baseUrlOf(config: unknown): URL | undefined {
    const { baseUrl } = (config ?? {}) as { baseUrl?: unknown }
    const written = typeof baseUrl === 'string' ? BASE.exec(baseUrl) : null

    if (!written || !URL.canParse(written[0]) || !staysUnder(written[1] ?? '')) return undefined

    const url = new URL(written[0])

    return url.username || url.password ? undefined : url
}

/** `path` after the base URL's own path; undefined when it is not one Grant sends. */
export function joinPath(base: URL, path: string): URL | undefined {
    if (!PATH.test(path)) return undefined

    const [pathname = ''] = path.split('?')

    if (!staysUnder(pathname)) return undefined

    // A URL parser writes `'` as %27 in a query, and `encodeURIComponent` leaves it: written so first.
    const asked = pathname + path.slice(pathname.length).replaceAll("'", '%27')
    const whole = `${base.origin}${base.pathname.replace(/\/+$/, '')}${asked}`
    const url = new URL(whole)

    // Anything else the parser would rewrite is refused: what was checked is what is sent.
    return url.href === whole ? url : undefined
}
