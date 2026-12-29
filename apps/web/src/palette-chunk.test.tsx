// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// A palette chunk that cannot be loaded: the page stays, and a second opening asks for a fresh one.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Me } from './api.ts'
import './i18n.ts'
import { PaletteLauncher, type PaletteProps } from './palette-launcher.tsx'

const me: Me = {
    user: { id: 'u-1', email: 'alice@acme.test', name: 'Alice', isInstanceAdmin: false },
    organizations: [],
    activeOrganizationId: null,
    workingOrganizationId: null,
    permissions: []
}
const FakePalette = ({ onClose }: PaletteProps) => (
    <dialog className="palette" open aria-label="Search or go to">
        <button type="button" onClick={onClose}>
            Close
        </button>
    </dialog>
)

let container: HTMLDivElement
let root: Root
const settle = async () => {
    for (let round = 0; round < 12; round += 1) {
        await act(() => new Promise((resolve) => setTimeout(resolve, 5)))
    }
}

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
})
afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
})

it('keeps the page and what was typed, and tries a fresh chunk on the next opening', async () => {
    let calls = 0
    const load = vi.fn(async () => {
        calls += 1
        if (calls === 1) throw new Error('the old chunk is not there')
        return FakePalette
    })
    const box = document.createElement('input')
    box.setAttribute('aria-label', 'Work in progress')
    box.value = 'not saved yet'
    container.append(box)
    root.render(<PaletteLauncher me={me} project={undefined} organization={undefined} load={load} />)
    await settle()

    const open = document.querySelector('button[aria-label^="Search or go to…"]') as HTMLButtonElement
    await act(async () => open.click())
    await settle()

    expect(calls).toBe(1)
    expect(document.querySelector('dialog.palette')).toBeNull()
    expect(box.value).toBe('not saved yet')
    expect(container.textContent).toContain('Search could not be loaded')
    expect(container.textContent).toContain('Reload the page once your work is saved')
    const again = [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'Try again'
    ) as HTMLButtonElement
    expect(again).not.toBeUndefined()

    await act(async () => again.click())
    await settle()

    expect(calls).toBe(2)
    expect(document.querySelector('dialog.palette')).not.toBeNull()
    expect(container.textContent).not.toContain('Search could not be loaded')
})

it('tries again on Ctrl+K after a failed load, not only from the note', async () => {
    let calls = 0
    const load = vi.fn(async () => {
        if (++calls === 1) throw new Error('the old chunk is not there')
        return FakePalette
    })
    root.render(<PaletteLauncher me={me} project={undefined} organization={undefined} load={load} />)
    await settle()
    await act(async () =>
        (document.querySelector('button[aria-label^="Search or go to…"]') as HTMLButtonElement).click()
    )
    await settle()
    expect(container.textContent).toContain('Search could not be loaded')
    await act(async () =>
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))
    )
    await settle()
    expect(calls).toBe(2)
    expect(document.querySelector('dialog.palette')).not.toBeNull()
})

it('says a slow load is loading, and opens when the chunk arrives', async () => {
    let release: (page: typeof FakePalette) => void = () => {}
    const load = vi.fn(
        () =>
            new Promise<typeof FakePalette>((resolve) => {
                release = resolve
            })
    )
    root.render(<PaletteLauncher me={me} project={undefined} organization={undefined} load={load} />)
    await settle()

    const open = document.querySelector('button[aria-label^="Search or go to…"]') as HTMLButtonElement
    await act(async () => open.click())
    await act(() => new Promise((resolve) => setTimeout(resolve, 260)))

    expect(document.querySelector('dialog.palette')).toBeNull()
    expect(container.textContent).toContain('Loading search…')

    await act(async () => release(FakePalette))
    await settle()
    expect(document.querySelector('dialog.palette')).not.toBeNull()
    expect(container.textContent).not.toContain('Loading search…')
})

it('restores the focus to what was focused when the dialog opened, not when the load began', async () => {
    let release: (page: typeof FakePalette) => void = () => {}
    const load = vi.fn(
        () =>
            new Promise<typeof FakePalette>((resolve) => {
                release = resolve
            })
    )
    const first = document.createElement('input')
    const second = document.createElement('input')
    root.render(<PaletteLauncher me={me} project={undefined} organization={undefined} load={load} />)
    await settle()
    document.body.append(first, second)

    await act(async () => first.focus())
    await act(async () => {
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))
    })
    await act(() => new Promise((resolve) => setTimeout(resolve, 260)))
    await act(async () => second.focus())
    await act(async () => release(FakePalette))
    await settle()
    expect(document.querySelector('dialog.palette')).not.toBeNull()
    const close = document.querySelector('dialog.palette button') as HTMLButtonElement
    await act(async () => close.click())
    await settle()

    expect(document.activeElement).toBe(second)
})
