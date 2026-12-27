// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node
// What a DOM without layout cannot show: the rules that hold a list's row together.

/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const css = readFileSync(new URL('./lists.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')

/** What is inside the media queries with this condition. */
const inside = (condition: string) =>
    css
        .split(`@media (${condition}) {`)
        .slice(1)
        .map((block) => {
            let depth = 1
            let end = 0
            while (depth > 0 && end < block.length) {
                if (block[end] === '{') depth += 1
                if (block[end] === '}') depth -= 1
                end += 1
            }

            return block.slice(0, end - 1)
        })
        .join('')

/** What the rules with this selector declare, at any width unless in `where`. */
const declared = (selector: string, where = css) =>
    [...where.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
        .filter(([, selectors = '']) => selectors.split(',').some((each) => each.trim() === selector))
        .map(([, , body = '']) => body)
        .join('')

describe('a row that its link covers', () => {
    it('leaves above the link what says more under the pointer, or is selected', () => {
        expect(declared('.ledger--go .cover::after')).toContain('inset: 0')

        for (const each of ['.over', '.sha', '.faces', 'time']) {
            expect(declared(`.ledger--go ${each}`), each).toContain('position: relative')
            expect(declared(`.ledger--go ${each}`), each).toContain('z-index: 1')
        }
    })
})

describe('a copy that was refused', () => {
    it('wraps its sentence in a width, inside a column that wraps nothing else', () => {
        expect(declared('.ledger .sha__refused')).toContain('white-space: normal')
        expect(declared('.ledger .sha__refused')).toContain('width: 12rem')
        expect(declared('.ledger .sha__refused')).toContain('max-width: 100%')
    })
})

describe('where a release ran', () => {
    it('wraps a long name of a place inside its flag, and keeps the stamp whole beside it', () => {
        // Its own width, up to a limit: one that may shrink to a letter would stand it on end.
        expect(declared('.ran__at > .flag')).toContain('width: max-content')
        expect(declared('.ran__at > .flag')).toContain('max-width: 10rem')
        expect(declared('.ran__at')).toContain('flex-wrap: wrap')
        expect(declared('.ran__at > .flag')).toContain('overflow-wrap: anywhere')
        expect(declared('.ran__at > .stamp')).toContain('flex: none')
        expect(declared('.ran__at')).toContain('max-width: 100%')
        expect(declared('.ran__place')).toContain('max-width: 100%')
        // Nothing keeps the whole on one line, which would push the table wider than the page.
        for (const each of ['.ran', '.ran__place', '.ran__at', '.ran__at > .flag']) {
            expect(declared(each), each).not.toContain('nowrap')
        }
    })
})

describe('a release in a window too narrow for its columns', () => {
    it('is a card, and short columns are kept from wrapping only where there is a table', () => {
        const card = inside('max-width: 63.99rem')

        expect(declared('.ledger--go tbody tr', card)).toContain('display: grid')
        expect(declared('.ledger--go tbody td[data-label]::before', card)).toContain(
            'content: attr(data-label)'
        )
        expect(declared('.ledger--go .ledger__fit', inside('min-width: 64rem'))).toContain(
            'white-space: nowrap'
        )
        expect(inside('min-width: 48rem')).not.toContain('.ledger__fit')
        // Of the runs list: a length of time stays whole, and a long name gives way only in a width still read.
        expect(declared('.ledger--go .ledger__end', inside('min-width: 64rem'))).toContain('nowrap')
        expect(declared('.who')).toContain('min-width: 9rem')
    })
})
