// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// A later language choice wins, though the earlier Thai chunk ends last.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { i18n, localeLoader } from './i18n.ts'
import { LocaleSwitch } from './locale-switch.tsx'

let container: HTMLElement
let root: Root

const settle = async (rounds = 10) => {
    for (let round = 0; round < rounds; round += 1) {
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 10))
        })
    }
}

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    window.localStorage.clear()
    document.documentElement.lang = 'en'
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
})

afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.restoreAllMocks()
    window.localStorage.clear()
    document.documentElement.lang = 'en'
    vi.unstubAllGlobals()
})

describe('a later language choice', () => {
    it('wins when the Thai chunk ends last', async () => {
        let finish = () => {}
        const held = new Promise<Awaited<ReturnType<typeof localeLoader.thai>>>((resolve) => {
            finish = () =>
                resolve({
                    default: {
                        common: {
                            language: { label: 'ภาษา', english: 'English', thai: 'ไทย', loadFailed: '' }
                        },
                        operate: {},
                        build: {},
                        settings: {},
                        errors: {},
                        guide: {}
                    }
                })
        })
        vi.spyOn(localeLoader, 'thai').mockReturnValue(held)

        await act(async () => {
            root.render(<LocaleSwitch />)
        })
        await settle(2)

        await act(async () => {
            container.querySelector<HTMLInputElement>('input[value="th"]')?.click()
        })
        await act(async () => {
            container.querySelector<HTMLInputElement>('input[value="en"]')?.click()
        })
        await settle(2)

        await act(async () => finish())
        await settle()

        expect(i18n.language).toBe('en')
        expect(document.documentElement.lang).toBe('en')
        expect(window.localStorage.getItem('grant-locale')).toBe('en')
        expect(container.querySelector<HTMLInputElement>('input[value="en"]')?.checked).toBe(true)
    })
})
