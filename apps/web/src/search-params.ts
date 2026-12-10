// SPDX-License-Identifier: Apache-2.0
// Search params as plain text, both ways. The router's default reads each value as JSON, so a link typed or
// shared by hand (`?q=1.40`) would arrive as the number 1.4, and only links the app wrote itself (quoted,
// `?q=%221.40%22`) would keep what was meant. Every filter is text, so text is what the pages get.
//
// A `+` is read as itself, not as a space as HTML forms write one: a tag holds `+` (`v1.2.0+build.7`), and
// a link typed by hand means what it says. The app writes a space as `%20` and a `+` as `%2B`.

/** Percent-decoded, or as written when the escapes are not UTF-8. */
function decode(text: string) {
    try {
        return decodeURIComponent(text)
    } catch {
        return text
    }
}

export function parsePlainSearch(search: string): Record<string, string> {
    const seen = new Set<string>()
    const entries: Array<[string, string]> = []

    for (const pair of search.replace(/^\?/, '').split('&')) {
        if (pair === '') {
            continue
        }

        const at = pair.indexOf('=')
        const key = decode(at === -1 ? pair : pair.slice(0, at))

        // The first of a repeated key, as a person reading the URL would expect.
        if (!seen.has(key)) {
            seen.add(key)
            entries.push([key, at === -1 ? '' : decode(pair.slice(at + 1))])
        }
    }

    // fromEntries defines each key as its own: `__proto__` stays a key, never the object's prototype.
    return Object.fromEntries(entries)
}

export function stringifyPlainSearch(search: Record<string, unknown>): string {
    const pairs = Object.entries(search)
        .filter(([, value]) => value !== undefined && value !== null)
        .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)

    return pairs.length > 0 ? `?${pairs.join('&')}` : ''
}
