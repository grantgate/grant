// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// A dialog that has to stay: what a browser can do to close it, and what is left of it afterwards. Closing
// it from here stands for the browser doing so, which no key in this environment can.

import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Dialog } from './dialog.tsx'

let container: HTMLDivElement
let root: Root
let opener: HTMLButtonElement

beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    // As a browser does: `close` is heard after the call that closed it, not inside it.
    vi.spyOn(HTMLDialogElement.prototype, 'close').mockImplementation(function (this: HTMLDialogElement) {
        if (!this.open) return
        this.open = false
        queueMicrotask(() => this.dispatchEvent(new Event('close')))
    })
    // The body is no control: calling `focus` on it moves nothing.
    vi.spyOn(document.body, 'focus').mockImplementation(() => {})
    // And on opening, the keyboard goes to the first control.
    vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(function (this: HTMLDialogElement) {
        this.open = true
        this.querySelector('input')?.focus()
    })
    opener = document.body.appendChild(document.createElement('button'))
    opener.focus()
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
})

afterEach(() => {
    act(() => root.unmount())
    container.remove()
    opener.remove()
    vi.restoreAllMocks()
})

const render = (node: ReactNode) => act(async () => root.render(node))
const dialog = () => container.querySelector('dialog') as HTMLDialogElement
const input = (name: string) => container.querySelector(`input[name="${name}"]`) as HTMLInputElement

function ask(stays: boolean, onClose = () => {}, onCancel?: () => void) {
    return (
        <Dialog label="Question" stays={stays} onClose={onClose} onCancel={onCancel}>
            <input name="first" />
            <input name="second" />
        </Dialog>
    )
}

/** The Escape key on `target`, and whether it was held back from the browser. */
function escapeOn(target: Element) {
    const key = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    target.dispatchEvent(key)

    return key.defaultPrevented
}

describe('a dialog that has to stay', () => {
    it('holds Escape back from the browser, on a control or on the body the keys fell to', async () => {
        await render(ask(true))

        expect(escapeOn(input('second'))).toBe(true)
        expect(escapeOn(document.body)).toBe(true)
        // What stands over it keeps its own Escape.
        expect(escapeOn(opener)).toBe(false)
    })

    it('leaves Escape alone once it may be closed, and after it is gone', async () => {
        await render(ask(true))
        await render(ask(false))
        expect(escapeOn(input('first'))).toBe(false)

        await render(ask(true))
        await render(null)
        expect(escapeOn(document.body)).toBe(false)
    })

    it('refuses the browser’s cancel, and lets the page hear of it', async () => {
        const onCancel = vi.fn()
        await render(ask(true, () => {}, onCancel))
        const cancel = new Event('cancel', { cancelable: true })
        await act(async () => void dialog().dispatchEvent(cancel))

        expect(cancel.defaultPrevented).toBe(true)
        expect(onCancel).toHaveBeenCalledOnce()

        await render(ask(false, () => {}, onCancel))
        const next = new Event('cancel', { cancelable: true })
        await act(async () => void dialog().dispatchEvent(next))
        expect(next.defaultPrevented).toBe(false)
    })

    it('opens again when the browser closes it, with what was typed and the keyboard where it was', async () => {
        const onClose = vi.fn()
        await render(ask(true, onClose))
        await act(async () => input('second').focus())
        input('second').value = 'typed'

        await act(async () => {
            // A browser gives the focus back to what opened it as it closes.
            opener.focus()
            dialog().close()
        })

        expect(dialog().open).toBe(true)
        expect(input('second').value).toBe('typed')
        expect(document.activeElement).toBe(input('second'))
        expect(onClose).not.toHaveBeenCalled()
    })

    it('closes as any other once it no longer has to stay', async () => {
        const onClose = vi.fn()
        await render(ask(true, onClose))
        await render(ask(false, onClose))
        await act(async () => dialog().close())

        expect(onClose).toHaveBeenCalledOnce()
        expect(dialog().open).toBe(false)
    })

    it('gives the focus back to what opened it when that could not take it while it was opened again', async () => {
        await render(ask(true))
        opener.disabled = true
        await act(async () => {
            ;(document.activeElement as HTMLElement).blur()
            dialog().close()
        })
        // The keyboard is on a control of the dialog when the page takes it away.
        await act(async () => input('second').focus())

        opener.disabled = false
        await render(null)

        expect(document.activeElement).toBe(opener)
    })
})

describe('the actions of a dialog', () => {
    // A `footer` in a dialog that the top bar holds is read as the page's own information.
    it('stand in a foot that is no landmark', async () => {
        await render(
            <Dialog title="Question" actions={<button type="button">Yes</button>} onClose={() => {}}>
                <input name="first" />
            </Dialog>
        )

        expect(dialog().querySelector('footer')).toBeNull()
        expect(dialog().querySelector('.dialog__foot button')?.textContent).toBe('Yes')
    })
})
