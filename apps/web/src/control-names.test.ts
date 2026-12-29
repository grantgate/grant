// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node
// A button or link that shows words and has a longer name keeps those words whole in the name, in every
// language: a person who speaks to the computer says what they see (WCAG 2.5.3). `pnpm a11y` finds this only
// on the pages it opens; this reads all of them.

/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs'
import { IntlMessageFormat } from 'intl-messageformat'
import { describe, expect, it } from 'vitest'

const LOCALES = ['en', 'th'] as const
const CONTROLS = ['Button', 'button', 'Link', 'a', 'summary']

type Words = Map<string, string[]>

/** Every text of a language by its key, whatever its namespace. */
function words(locale: string): Words {
    const found: Words = new Map()
    const folder = new URL(`../locales/${locale}/`, import.meta.url)
    const collect = (group: object, prefix: string) => {
        for (const [key, value] of Object.entries(group)) {
            if (typeof value === 'string') {
                found.set(prefix + key, [...(found.get(prefix + key) ?? []), value])
            } else collect(value as object, `${prefix}${key}.`)
        }
    }
    for (const file of readdirSync(folder).filter((name) => name.endsWith('.json'))) {
        collect(JSON.parse(readFileSync(new URL(file, folder), 'utf8')) as object, '')
    }

    return found
}

type Part = ReturnType<IntlMessageFormat['getAst']>[number]

/** A message as it is read, with `|` where a value goes and the `other` branch of a choice. */
const read = (parts: Part[]): string =>
    parts
        .map((part) => {
            if ('options' in part) return read(part.options.other?.value ?? [])

            // 0 is the parser's number for plain text.
            return part.type === 0 ? part.value : ' | '
        })
        .join('')

/** The words as they are matched: a space parts them, so Thai that runs on is one word. */
const tokens = (text: string) =>
    read(new IntlMessageFormat(text, 'en').getAst())
        .normalize('NFKD')
        .replace(/\([^()]*\)/g, '')
        .replace(/[^\p{L}\p{M}\p{N}|]+/gu, ' ')
        .toLowerCase()
        .split(' ')
        .filter(Boolean)

function holds(name: string, shown: string) {
    const all = tokens(name)
    const some = tokens(shown)

    return all.some((_, at) => some.every((word, offset) => all[at + offset] === word))
}

/** Where the braces that open before `from` close, or where a tag ends when there are none open. */
function closing(source: string, from: number, depth: number, end: '}' | '>') {
    let open = depth
    for (let at = from; at < source.length; at += 1) {
        if (source[at] === '{') open += 1
        if (source[at] === '}') open -= 1
        if (source[at] === end && open === 0) return at
    }

    return source.length
}

/** The keys a call of `t` may read: one, or the two sides of a choice. */
const keysOf = (argument: string) =>
    [...argument.matchAll(/'([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+)'/g)].map(([, key = '']) => key)
const CALL = /\bt[A-Za-z]*\(([^,()]*)/g

interface Control {
    at: string
    names: string[]
    shown: string[]
}

function controls(file: URL, path: string): Control[] {
    const source = readFileSync(file, 'utf8')

    return [...source.matchAll(/aria-label=\{/g)].flatMap((match) => {
        const inside = match.index + match[0].length
        const start = source.slice(0, match.index).search(/<[A-Za-z][A-Za-z.]*[^<]*$/)
        const tag = /^<([A-Za-z.]+)/.exec(source.slice(start))?.[1] ?? ''
        const labelled = closing(source, inside, 1, '}')
        const opened = closing(source, labelled + 1, 0, '>')
        if (!CONTROLS.includes(tag) || source[opened - 1] === '/') return []

        const body = source.slice(opened + 1, source.indexOf(`</${tag}>`, opened))
        const names = keysOf([...source.slice(inside, labelled).matchAll(CALL)][0]?.[1] ?? '')
        const shown = [...body.matchAll(CALL)].flatMap(([, argument = '']) => keysOf(argument))
        const line = source.slice(0, match.index).split('\n').length

        return names.length > 0 && shown.length > 0 ? [{ at: `${path}:${line}`, names, shown }] : []
    })
}

const root = new URL('./', import.meta.url)
const all = (readdirSync(root, { recursive: true }) as string[])
    .filter((path) => path.endsWith('.tsx') && !/\.(test|fixtures)\.tsx$/.test(path))
    .flatMap((path) => controls(new URL(path, root), path))

describe('the name of a control that shows words', () => {
    it('is read from the sources', () => {
        // Fewer would mean the reading is broken, not that the buttons are gone.
        expect(all.length).toBeGreaterThan(30)
    })

    it.each(LOCALES)('holds those words whole in %s', (locale) => {
        const text = words(locale)
        const wrong = all.flatMap(({ at, names, shown }) =>
            names
                .filter((name) => {
                    const long = text.get(name) ?? []

                    return !shown.some((key) =>
                        (text.get(key) ?? []).some((short) => long.some((each) => holds(each, short)))
                    )
                })
                .map((name) => `${at} ${name} does not hold ${shown.join(' or ')}`)
        )

        expect(wrong).toEqual([])
    })
})
