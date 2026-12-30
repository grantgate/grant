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

/** Every rule of a sheet, with the queries it stands under. */
function rules(css: string) {
    const found: { media: string[]; selector: string; body: string }[] = []
    const open: string[] = []
    for (const [, before = '', brace] of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]*)([{}])/g)) {
        if (brace === '{') open.push(before.trim().split(';').at(-1)?.trim() ?? '')
        else {
            const selector = open.pop() ?? ''
            const media = open.filter((each) => each.startsWith('@media'))
            if (!selector.startsWith('@')) found.push({ media, selector, body: before })
        }
    }

    return found
}

describe('editing on a narrow screen', () => {
    // A DOM has no layout or pointer: which screens lose the form is held here (D-04.3, WCAG 1.4.4).
    const touched = ['@media (max-width: 47.99rem) and (pointer: coarse)']
    const all = sheets(new URL('./', import.meta.url)).flatMap((sheet) => rules(readFileSync(sheet, 'utf8')))
    const changes = (selector: string) => /\.(edits|routes__do)\b/.test(selector)

    it('leaves what changes out only where the screen is touched too, as a phone is', () => {
        const hidden = all.filter(({ selector, body }) => changes(selector) && /display:\s*none/.test(body))

        expect(hidden.map(({ selector }) => selector).sort()).toEqual([
            '.cardrow__do.edits',
            '.edits',
            '.envbig .edits',
            '.routes__do'
        ])
        for (const rule of hidden) expect(rule.media, rule.selector).toEqual(touched)
    })

    it('says that it is left out only there', () => {
        const said = all.filter(
            ({ selector, body }) => selector === '.phone-only' && !/display:\s*none/.test(body)
        )

        expect(said.map(({ media }) => media)).toEqual([touched])
    })
})

describe('the menu of an action', () => {
    it('goes on below where a mouse, which cannot slide it along, has no room for it', () => {
        const css = readFileSync(new URL('./builder.css', import.meta.url), 'utf8')
        const wraps = rules(css).filter(
            ({ selector, body }) => selector === '.builder__menu' && /flex-wrap:\s*wrap/.test(body)
        )

        expect(wraps.map(({ media }) => media)).toEqual([
            ['@media (max-width: 63.99rem) and (pointer: fine)']
        ])
    })
})

describe('the help drawer', () => {
    const help = () => rules(readFileSync(new URL('./help.css', import.meta.url), 'utf8'))

    it('keeps its foot, which turns the following off, everywhere but on a phone', () => {
        const hidden = help().filter(
            ({ selector, body }) => selector === '.helppanel__foot' && /display:\s*none/.test(body)
        )

        expect(hidden.map(({ media }) => media)).toEqual([
            ['@media (max-width: 47.99rem) and (pointer: coarse)']
        ])
    })

    // A head and a foot that stay would leave the text no room, or lie over its links.
    it('scrolls as one where the window is short', () => {
        const short = help()
            .filter(({ media }) => media.join() === '@media (max-width: 63.99rem) and (max-height: 24rem)')
            .map(({ selector, body }) => [selector, body.replace(/\s+/g, ' ').trim()])

        expect(short).toEqual([
            ['.helppanel', 'grid-template-rows: none; grid-auto-rows: max-content; overflow-y: auto;'],
            ['.helppanel__body', 'overflow: visible;']
        ])
    })
})
