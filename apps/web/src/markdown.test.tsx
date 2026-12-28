// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The Markdown our notes use, as React elements and never HTML.

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { Markdown } from './markdown.tsx'

const container = document.body.appendChild(document.createElement('div'))
const root = createRoot(container)

afterEach(async () => {
    await act(async () => root.render(<Markdown text="" />))
})

describe('Markdown', () => {
    it('renders headings, both lists, bold, code and paragraphs without raw markers', async () => {
        await act(async () =>
            root.render(
                <Markdown
                    text={
                        '# Note title\n\n## What you get\n\n- One **bold** thing\n- A `code` word\n\n1. First\n2. Second\n\nLast paragraph.'
                    }
                />
            )
        )

        // A note sits under its section's heading: one level down, in the tag and in its look.
        expect(container.querySelector('h3')?.textContent).toBe('Note title')
        expect(container.querySelector('h3')?.className).toBe('label')
        expect(container.querySelector('h4')?.textContent).toBe('What you get')
        expect(container.querySelector('h2')).toBeNull()
        expect([...container.querySelectorAll('ul li')].map((each) => each.textContent)).toEqual([
            'One bold thing',
            'A code word'
        ])
        expect([...container.querySelectorAll('ol li')].map((each) => each.textContent)).toEqual([
            'First',
            'Second'
        ])
        expect(container.querySelector('strong')?.textContent).toBe('bold')
        expect(container.querySelector('code')?.textContent).toBe('code')
        expect(container.querySelector('p')?.textContent).toBe('Last paragraph.')
        expect(container.textContent).not.toContain('**')
        expect(container.textContent).not.toContain('##')
    })

    it('shows a link’s words and address as text, never as an anchor or HTML', async () => {
        await act(async () =>
            root.render(<Markdown text={'Read [the guide](https://docs.acme.test/x) and <b>this</b>.'} />)
        )

        expect(container.querySelector('a')).toBeNull()
        expect(container.textContent).toBe('Read the guide (https://docs.acme.test/x) and <b>this</b>.')
        expect(container.querySelector('b')).toBeNull()
    })
})
