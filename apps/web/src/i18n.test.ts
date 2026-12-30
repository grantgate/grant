// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node
// Every message has its other language and the same ICU arguments, and the keys are typed.

import { readdirSync, readFileSync } from 'node:fs'
import { IntlMessageFormat } from 'intl-messageformat'
import { describe, expect, it } from 'vitest'
import { i18n } from './i18n.ts'

const folder = (locale: 'en' | 'th') => new URL(`../locales/${locale}/`, import.meta.url)
const namespaces = (locale: 'en' | 'th') =>
    readdirSync(folder(locale))
        // What the server says is in Thai only, and checked against its registry (server-words.test.ts).
        .filter((name) => name.endsWith('.json') && name !== 'words.json')
        .map((name) => name.slice(0, -'.json'.length))
        .sort()

const read = (locale: 'en' | 'th', namespace: string): unknown =>
    JSON.parse(readFileSync(new URL(`${namespace}.json`, folder(locale)), 'utf8'))

const flat = (value: unknown, before = ''): Record<string, string> => {
    if (typeof value === 'string') return { [before]: value }
    if (typeof value !== 'object' || value === null) return {}

    return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).flatMap(([key, inner]) =>
            Object.entries(flat(inner, before ? `${before}.${key}` : key))
        )
    )
}

type Node = {
    type: number
    value?: unknown
    options?: Record<string, { value: Node[] }>
    children?: Node[]
}

/** The placeholders, tags and form types an ICU message uses, whatever its language. */
const uses = (message: string) => {
    const ast = new IntlMessageFormat(message, 'en').getAst() as unknown as Node[]
    const found = new Set<string>()
    const walk = (nodes: Node[]) => {
        for (const node of nodes) {
            if (node.type === 1 || node.type === 2 || node.type === 3 || node.type === 4) {
                found.add(`argument:${String(node.value)}`)
                if (node.type !== 1) found.add(`form:${node.type}:${String(node.value)}`)
            } else if (node.type === 5 || node.type === 6) {
                found.add(`argument:${String(node.value)}`)
                for (const option of Object.values(node.options ?? {})) walk(option.value)
            } else if (node.type === 8) {
                found.add(`tag:${String(node.value)}`)
                walk(node.children ?? [])
            }
        }
    }

    walk(ast)

    return [...found].sort()
}

describe('the dashboard messages', () => {
    it('have the same namespaces in both languages', () => {
        expect(namespaces('th')).toEqual(namespaces('en'))
    })

    it.each(namespaces('en'))(
        '%s has every key in both languages, with the same ICU arguments',
        (namespace) => {
            const en = flat(read('en', namespace))
            const th = flat(read('th', namespace))

            expect(Object.keys(th).sort()).toEqual(Object.keys(en).sort())

            for (const [key, source] of Object.entries(en)) {
                const translated = th[key]

                expect(translated, key).toBeTypeOf('string')
                expect(uses(String(translated)), key).toEqual(uses(source))
            }
        }
    )

    it('types message keys, so a wrong key fails the type check', () => {
        const t = i18n.getFixedT(null, 'common')

        expect(t('language.label')).toBe('Language')
        const wrong = () => {
            // @ts-expect-error no message has this key
            t('language.missing')
        }
        void wrong
    })
})
