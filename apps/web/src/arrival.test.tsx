// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { useFocusOnArrival, usePageTitle } from './arrival.ts'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
})

afterEach(() => {
    act(() => root.unmount())
    container.remove()
})

/** Renders, and lets what watches the page hear of it. */
const render = (node: ReactNode) => act(async () => root.render(node))

function Frame({ path, project, children }: { path?: string; project?: string; children: ReactNode }) {
    usePageTitle(project)
    useFocusOnArrival(path)

    return children
}

const page = (heading: string) => (
    <main id="main" tabIndex={-1}>
        <h1>{heading}</h1>
    </main>
)

describe('the title of the tab', () => {
    it('is the heading of the page and its project, as they are now', async () => {
        await render(<Frame project="Shop">{page('Loading')}</Frame>)
        expect(document.title).toBe('Loading · Shop · Grant')

        await render(<Frame project="Shop">{page('v1.4.0')}</Frame>)
        expect(document.title).toBe('v1.4.0 · Shop · Grant')

        await render(
            <Frame>
                <main />
            </Frame>
        )
        expect(document.title).toBe('Grant')
    })
})

describe('the keyboard on a new page', () => {
    const main = () => container.querySelector('main')

    it('goes to the page where what was pressed went with the page before', async () => {
        await render(
            <Frame path="/one">
                <button key="gone" type="button">
                    Open
                </button>
            </Frame>
        )
        container.querySelector('button')?.focus()

        // The page's code is not there yet, and then it is.
        await render(
            <Frame path="/two">
                <p>Loading</p>
            </Frame>
        )
        await render(<Frame path="/two">{page('Two')}</Frame>)

        expect(document.activeElement).toBe(main())
    })

    it('stays where it still is, and is not moved on the first page', async () => {
        const menu = (path: string) => (
            <Frame path={path}>
                <a href="/two">Menu</a>
                {page(path)}
            </Frame>
        )

        await render(menu('/one'))
        expect(document.activeElement).toBe(document.body)

        container.querySelector('a')?.focus()
        await render(menu('/two'))

        expect(document.activeElement).toBe(container.querySelector('a'))
    })
})
