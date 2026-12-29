// SPDX-License-Identifier: Apache-2.0
// The lines the dashboard says while it waits, read from its own words: every text that ends in "…" says so,
// but for the few named here. A new text that ends so and is none is then told as a view that never loaded.

import { readdirSync, readFileSync } from 'node:fs'

/** Buttons that open a question, and what a box asks to be filled with: by file and whole key. */
const NOT_WAITING = [
    'common.json:palette.searchOrGo',
    'operate.json:connections.delete',
    'operate.json:releases.chooseType',
    'operate.json:runs.cancelRun',
    'operate.json:runs.rejectOpen',
    'operate.json:runs.withdrawRequest',
    'settings.json:import.choose'
]

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A pattern for each such line in one language, with anything where a value goes. */
export function waitingLines(locale: string): string[] {
    const folder = new URL(`../locales/${locale}/`, import.meta.url)
    const found: string[] = []
    const unused = new Set(NOT_WAITING)
    const read = (group: object, at: string) => {
        for (const [key, value] of Object.entries(group)) {
            const name = `${at}${key}`
            if (typeof value !== 'string') read(value as object, `${name}.`)
            else if (value.endsWith('…') && !unused.delete(name)) {
                found.push(
                    value
                        .split(/\{[^{}]*\}/)
                        .map(escaped)
                        .join('.*')
                )
            }
        }
    }
    for (const file of readdirSync(folder).filter((name) => name.endsWith('.json'))) {
        read(JSON.parse(readFileSync(new URL(file, folder), 'utf8')) as object, `${file}:`)
    }
    // An exception that fits no text any more would be one for whatever takes its key next.
    if (unused.size > 0) throw new Error(`${locale} has no such waiting line: ${[...unused].join(', ')}`)

    return [...new Set(found)]
}
