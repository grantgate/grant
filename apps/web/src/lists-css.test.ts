// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node
// What a DOM without layout cannot show: the rules that hold a list's row together.

/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const css = readFileSync(new URL('./lists.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')

/** What the rules with this selector declare, at any width. */
const declared = (selector: string) =>
    [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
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
