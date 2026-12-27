// SPDX-License-Identifier: Apache-2.0
// @vitest-environment node
// What a DOM without layout cannot show: the rules that hold the places of a release at each width.

/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const css = readFileSync(new URL('./components.css', import.meta.url), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    ''
)

/** The rules inside every media query with this condition. */
function media(condition: string) {
    const rules: { selectors: string[]; body: string }[] = []
    const blocks = css.split(`@media (${condition}) {`).slice(1)

    for (const block of blocks) {
        let depth = 1
        let end = 0
        while (depth > 0 && end < block.length) {
            if (block[end] === '{') depth += 1
            if (block[end] === '}') depth -= 1
            end += 1
        }
        for (const [, selector = '', body = ''] of block
            .slice(0, end - 1)
            .matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
            rules.push({ selectors: selector.split(',').map((each) => each.trim()), body })
        }
    }

    return rules
}

/** What the rules with this selector declare there. */
const declared = (rules: ReturnType<typeof media>, selector: string) =>
    rules
        .filter(({ selectors }) => selectors.includes(selector))
        .map(({ body }) => body)
        .join('')

describe('the places on a phone', () => {
    const phone = media('max-width: 47.99rem')

    it('draws one line between two places and one at the top, whatever order they stand in', () => {
        // Each place has the line over it, and the first one's is the top of the box.
        expect(declared(phone, '.places')).toContain('border-top: 0')
        expect(declared(phone, '.places > .place')).toContain('border-top: 1px solid var(--ink)')
        // None takes its line away again: the one moved up would then meet the next without one.
        expect(
            phone.filter(({ selectors, body }) =>
                selectors.some((each) => /\.place\b/.test(each) && body.includes('border-top: 0'))
            )
        ).toEqual([])
    })
})

describe('the head of a place on a phone', () => {
    const phone = media('max-width: 47.99rem')

    it('gives what succeeded there half the width at most, so that the name is not broken up', () => {
        expect(declared(phone, '.place__head')).toContain(
            'grid-template-columns: minmax(0, 1fr) fit-content(50%)'
        )
    })
})
