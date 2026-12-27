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

/** The rules that hold at every width. */
function everywhere() {
    const at = css.indexOf('@media (')

    return [...css.slice(0, at).matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector = '', body = '']) => ({
        selectors: selector.split(',').map((each) => each.trim()),
        body
    }))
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

describe('a form open in a place below a wide window', () => {
    const narrow = media('max-width: 71.99rem')
    const open = '.places--open:where(:not(.places--fork))'

    it('takes the line’s whole width, the other places sharing the row under it', () => {
        expect(declared(narrow, open)).toContain('display: flex')
        expect(declared(narrow, open)).toContain('flex-wrap: wrap')
        expect(declared(narrow, `${open} > .place`)).toContain('flex: 1 1 10rem')
        const first = declared(narrow, `${open} > .place.place--open`)
        expect(first).toContain('flex-basis: 100%')
        expect(first).toContain('order: -1')
        // A phone stacks them as a grid again.
        expect(declared(media('max-width: 47.99rem'), '.places--open')).toContain('display: grid')
    })
})

describe('the form beside what happens next', () => {
    const rules = everywhere()

    // Not as columns of a grid: with the foot across them all, an empty column would stay beside the two.
    it('shares the whole width between the two, with the foot under them', () => {
        expect(declared(rules, '.press--beside')).toContain('display: flex')
        expect(declared(rules, '.press--beside')).toContain('flex-wrap: wrap')
        expect(declared(rules, '.press--beside > .press__form')).toContain('flex: 1 1 17rem')
        expect(declared(rules, '.press--beside > .press__next')).toContain('flex: 1 1 17rem')
        expect(declared(rules, '.press--beside > .press__foot')).toContain('flex-basis: 100%')
    })
})

describe('words too long for their place', () => {
    const rules = everywhere()

    it('break inside the place and the form, rather than push them wide', () => {
        expect(declared(rules, '.place__body')).toContain('overflow-wrap: anywhere')
        expect(declared(rules, '.press__form')).toContain('overflow-wrap: anywhere')
        // A fieldset is otherwise never narrower than what it holds.
        expect(declared(rules, '.press__form fieldset')).toContain('min-width: 0')
    })
})
