// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Choices } from './choices.tsx'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let container: HTMLElement
let root: Root

beforeEach(() => {
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
})

afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
})

const options = [
    { id: 'dev', name: 'Development' },
    { id: 'production', name: 'Production' }
]
const show = async (chosen: string[]) => {
    const choose = vi.fn()
    await act(async () =>
        root.render(<Choices legend="Where" options={options} chosen={chosen} onChoose={choose} />)
    )
    return choose
}
const boxes = () =>
    [...container.querySelectorAll('label')].map((label) => [
        label.textContent,
        label.querySelector('input')?.checked
    ])
const press = async (name: string) => {
    const label = [...container.querySelectorAll('label')].find((each) => each.textContent === name)
    await act(async () => label?.querySelector('input')?.click())
}

describe('choices', () => {
    it('gives what is chosen in the order of the options', async () => {
        const choose = await show(['production'])

        await press('Development')

        expect(choose).toHaveBeenLastCalledWith(['dev', 'production'])
    })

    it('shows one chosen and not offered as a box of its own, and keeps it until it is unticked', async () => {
        const choose = await show(['preview', 'production'])

        expect(boxes()).toEqual([
            ['Development', false],
            ['Production', true],
            ['missing: preview', true]
        ])
        await press('Development')
        expect(choose).toHaveBeenLastCalledWith(['dev', 'production', 'preview'])
        await press('Production')
        expect(choose).toHaveBeenLastCalledWith(['preview'])
        await press('missing: preview')
        expect(choose).toHaveBeenLastCalledWith(['production'])
    })

    it('shows one that is chosen twice once', async () => {
        await show(['preview', 'preview'])

        expect(boxes().filter(([name]) => name === 'missing: preview')).toHaveLength(1)
    })
})
