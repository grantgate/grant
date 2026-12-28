// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// A page that is a chunk of its own, where the chunk cannot be fetched.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Chunk, chunkOf } from './lazy-page.tsx'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

let container: HTMLDivElement
let root: Root
const reload = vi.fn()

beforeEach(() => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    vi.spyOn(window.location, 'reload').mockImplementation(reload)
})
afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.restoreAllMocks()
})

const Loaded = () => <p>The rules</p>
const Named = ({ name }: { name: string }) => <p>{name}</p>
const gone = () => Promise.reject(new TypeError('Failed to fetch dynamically imported module'))
const draw = async (chunk: ReturnType<typeof chunkOf>) => act(async () => root.render(<Chunk of={chunk} />))
const again = () => act(async () => container.querySelector('button')?.click())

describe('a page that is loaded by itself', () => {
    it('says that it could not be loaded and loads it when asked again, without a reload', async () => {
        const load = vi
            .fn()
            .mockImplementationOnce(gone)
            .mockImplementationOnce(gone)
            .mockResolvedValue(Loaded)
        await draw(chunkOf(load))

        expect(container.querySelector('[role="alert"]')?.textContent).toContain('could not be loaded')

        await again()
        expect(container.querySelector('[role="alert"]')).not.toBeNull()

        await again()
        expect(container.textContent).toBe('The rules')
        expect(load).toHaveBeenCalledTimes(3)
        expect(reload).not.toHaveBeenCalled()
    })

    it('gives a part of a page what it takes, and calls it what it is when it cannot be had', async () => {
        const load = vi.fn().mockImplementationOnce(gone).mockResolvedValue(Named)
        const chunk = chunkOf<{ name: string }>(load)

        await act(async () => root.render(<Chunk of={chunk} props={{ name: 'Rules' }} what="section" />))
        expect(container.textContent).toContain('This section could not be loaded.')

        await again()
        expect(container.textContent).toBe('Rules')
    })

    it('asks once ahead, and shows it at once when it is opened', async () => {
        const load = vi.fn().mockResolvedValue(Loaded)
        const chunk = chunkOf(load)

        await act(async () => chunk.preload())
        await draw(chunk)

        expect(container.textContent).toBe('The rules')
        expect(load).toHaveBeenCalledTimes(1)
    })

    it('asks again when opened after it could not be had ahead', async () => {
        const load = vi.fn().mockImplementationOnce(gone).mockResolvedValue(Loaded)
        const chunk = chunkOf(load)

        await act(async () => chunk.preload())
        await draw(chunk)

        expect(container.textContent).toBe('The rules')
        expect(load).toHaveBeenCalledTimes(2)
    })
})
