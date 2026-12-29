// SPDX-License-Identifier: Apache-2.0
// The texts that are bundled (14 §8.2): one for each `?`, in both languages, and none that nothing opens.

import en from 'virtual:grant-help/en'
import th from 'virtual:grant-help/th'
import { describe, expect, it } from 'vitest'
import type { Block, HelpText, HelpTexts, Inline } from './help-markdown.ts'
import { HELP_TOPICS } from './help-topics.ts'

const pages = import.meta.glob<string>(['./**/*.tsx', '!./**/*.test.tsx', '!./**/*.fixtures.tsx'], {
    query: '?raw',
    import: 'default',
    eager: true
})

const inlines = (block: Block): Inline[] =>
    'p' in block ? block.p : 'list' in block ? block.list.flat() : []
const linked = (parts: Inline[]): string[] =>
    parts.flatMap((part) => {
        if (typeof part === 'string' || 'code' in part) return []
        return 'to' in part ? [part.to, ...linked(part.words)] : linked(part.bold)
    })
const leadsTo = (text: HelpText) => [...text.related, ...linked(text.body.flatMap(inlines))]
const said = (parts: Inline[]): string =>
    parts
        .map((part) => {
            if (typeof part === 'string') return part
            if ('code' in part) return part.code
            return said('bold' in part ? part.bold : part.words)
        })
        .join('')
const wordsOf = (text: HelpText, locale: string) =>
    [
        ...new Intl.Segmenter(locale, { granularity: 'word' }).segment(
            text.body.map((block) => ('code' in block ? block.code : said(inlines(block)))).join(' ')
        )
    ].filter((each) => each.isWordLike).length

describe('the help texts', () => {
    it('are there in both languages for every `?`', () => {
        for (const topic of HELP_TOPICS) {
            expect(en[topic], `en ${topic}`).toBeDefined()
            expect(th[topic], `th ${topic}`).toBeDefined()
        }
        expect(Object.keys(th)).toEqual(Object.keys(en))
    })

    it('are each opened by a `?`, or led to from a text that is', () => {
        const reached = new Set<string>(HELP_TOPICS)
        // A set grows while it is walked, and what is added is walked too.
        for (const key of reached) for (const next of leadsTo(en[key] as HelpText)) reached.add(next)

        expect([...reached].sort()).toEqual(Object.keys(en).sort())
    })

    /** Boxes with no `?` of their own: reached by the shortcut, by following the focus, and by links. */
    const BY_BOX_ALONE = [
        'environment.protected',
        'releaseType.matching.branches',
        'releaseType.lifecycle.supersede',
        'releaseType.lifecycle.reannounce'
    ]

    it('has a `?` for every topic, but for the boxes that are reached without one', () => {
        const source = Object.values(pages).join('\n')
        // A `?` is told its topic as it stands, or takes it from a list of topics its page keeps.
        const asked = new Set(
            [...source.matchAll(/(?<![-\w])(?:topic|help)="([^"]+)"/g)].map(([, key]) => key)
        )
        for (const [, list] of source.matchAll(/HelpTopic>+ = \{([^}]*)\}/g))
            for (const [, key] of (list as string).matchAll(/'([^']+)'/g)) asked.add(key)

        expect(HELP_TOPICS.filter((topic) => !asked.has(topic))).toEqual(BY_BOX_ALONE)
    })

    it('has no box that names a topic there is not', () => {
        const source = Object.values(pages).join('\n')

        for (const topic of BY_BOX_ALONE) expect(source, topic).toContain(`data-help="${topic}"`)
        for (const [, named] of source.matchAll(/data-help="([^"]+)"/g)) {
            expect(HELP_TOPICS as readonly string[]).toContain(named)
        }
    })

    it.each([
        ['en', en, '**Example:**'],
        ['th', th, '**ตัวอย่าง:**']
    ] satisfies [string, HelpTexts, string][])('keep to the rules in %s', (locale, texts) => {
        const example = locale === 'en' ? 'Example:' : 'ตัวอย่าง:'

        for (const [key, text] of Object.entries(texts)) {
            expect(text.summary.length, `${key}: summary`).toBeLessThanOrEqual(160)
            expect(wordsOf(text, locale), `${key}: words`).toBeLessThanOrEqual(300)
            expect(
                text.body.some((block) => 'code' in block || said(inlines(block)).startsWith(example)),
                `${key}: an example`
            ).toBe(true)
            for (const next of leadsTo(text)) expect(texts[next], `${key} → ${next}`).toBeDefined()
        }
    })

    it('lead to the same texts in both languages', () => {
        for (const [key, text] of Object.entries(en)) {
            const other = th[key] as HelpText

            expect(other.related, key).toEqual(text.related)
            expect(linked(other.body.flatMap(inlines)).sort(), key).toEqual(
                linked(text.body.flatMap(inlines)).sort()
            )
        }
    })
})
