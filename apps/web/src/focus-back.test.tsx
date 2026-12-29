// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { useFocusBack } from './focus-back.ts'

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

const render = (node: ReactNode) => act(async () => root.render(node))

function Form({ off, confirm }: { off: boolean; confirm?: boolean }) {
    const form = useFocusBack(off)

    return (
        <>
            <form ref={form}>
                <fieldset disabled={off}>
                    <button type="button">Cancel</button>
                    <button type="submit">Save</button>
                </fieldset>
                {confirm && <button type="button">Confirm</button>}
            </form>
            <input />
        </>
    )
}

const button = () => container.querySelector('[type="submit"]') as HTMLButtonElement
/** As a browser does to what has the focus in a fieldset that is turned off; this DOM does not. */
const dropped = () => act(() => button().blur())

describe('a fieldset that was off while it saved', () => {
    it('gives the focus back to what had it', async () => {
        await render(<Form off={false} />)
        button().focus()

        await render(<Form off />)
        dropped()
        await render(<Form off={false} />)

        expect(document.activeElement).toBe(button())
    })

    it('gives it to the submit button where what had it is gone', async () => {
        await render(<Form off={false} confirm />)
        const confirm = container.querySelector('form > button') as HTMLButtonElement
        confirm.focus()

        await render(<Form off confirm />)
        act(() => confirm.blur())
        await render(<Form off={false} />)

        expect(document.activeElement).toBe(button())
    })

    it('leaves it where the reader has taken it meanwhile', async () => {
        await render(<Form off={false} />)
        button().focus()

        await render(<Form off />)
        dropped()
        const input = container.querySelector('input') as HTMLInputElement
        input.focus()
        await render(<Form off={false} />)

        expect(document.activeElement).toBe(input)
    })
})
