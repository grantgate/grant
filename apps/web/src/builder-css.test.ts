// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node
// The sheets are one cascade: a class the builder styles by a name another sheet has changes that sheet's
// pages too, which a DOM without layout does not show.

/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const sheets = (folder: URL) =>
    readdirSync(folder)
        .filter((name) => name.endsWith('.css'))
        .map((name) => new URL(name, folder))

const selectors = (sheet: URL) =>
    [
        ...readFileSync(sheet, 'utf8')
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .matchAll(/([^{};]+)\{/g)
    ]
        .map(([, before = '']) => before.trim())
        .filter((before) => !before.startsWith('@'))
        .flatMap((before) => before.split(','))

const classes = (selector: string) => [...selector.matchAll(/\.([a-z][\w-]*)/gi)].map(([, name]) => name)

describe('the stylesheet of the builder', () => {
    it('takes no class name of another sheet', () => {
        const builder = new URL('./builder.css', import.meta.url)
        const others = [
            ...sheets(new URL('./', import.meta.url)),
            ...sheets(new URL('../../../packages/ui/src/styles/', import.meta.url))
        ].filter((sheet) => sheet.href !== builder.href)
        const taken = new Set(others.flatMap(selectors).flatMap(classes))
        // A selector takes the name it starts from: `.actrow .chip` is a chip only inside a row of its own.
        const own = selectors(builder).flatMap((each) => classes(each).slice(0, 1))

        expect(taken.size).toBeGreaterThan(0)
        expect([...new Set(own.filter((name) => taken.has(name)))]).toEqual([])
    })
})

describe('a page with the draft bar', () => {
    // A DOM has no layout: `pnpm a11y` cannot see what a bar covers either, so the rule itself is held.
    it('keeps what is brought into view below the bar, where the bar stays on the screen', () => {
        const css = readFileSync(new URL('./builder.css', import.meta.url), 'utf8')

        expect(css).toMatch(
            /@media \(min-width: 64rem\) \{\s*:root:has\(\.draftbar\) \{\s*scroll-padding-top: calc\(var\(--top\) \+ 3\.25rem/
        )
        // A second offset on one element would add to the page's.
        expect(css).not.toMatch(/scroll-margin-top/)
    })
})
