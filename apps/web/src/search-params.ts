// SPDX-License-Identifier: Apache-2.0
// Search params as plain text, both ways. The router's default reads each value as JSON, so a link typed or
// shared by hand (`?q=1.40`) would arrive as the number 1.4, and only links the app wrote itself (quoted,
// `?q=%221.40%22`) would keep what was meant. Every filter is text, so text is what the pages get.

export function parsePlainSearch(search: string): Record<string, string> {
    const seen = new Set<string>()
    const entries: Array<[string, string]> = []

    for (const [key, value] of new URLSearchParams(search)) {
        // The first of a repeated key, as a person reading the URL would expect.
        if (!seen.has(key)) {
            seen.add(key)
            entries.push([key, value])
        }
    }

    // fromEntries defines each key as its own: `__proto__` stays a key, never the object's prototype.
    return Object.fromEntries(entries)
}

export function stringifyPlainSearch(search: Record<string, unknown>): string {
    const query = new URLSearchParams()

    for (const [key, value] of Object.entries(search)) {
        if (value !== undefined && value !== null) {
            query.set(key, String(value))
        }
    }

    const text = query.toString()

    return text ? `?${text}` : ''
}
