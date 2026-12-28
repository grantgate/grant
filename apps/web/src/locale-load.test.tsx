// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// What a failed Thai chunk does: English stays, it is tried again, and the switch says so.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { localeLoader, startI18n } from './i18n.ts'
import { LocaleSwitch } from './locale-switch.tsx'

let container: HTMLElement
let root: Root

const settle = async () => {
    for (let round = 0; round < 20; round += 1) {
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

describe('a Thai chunk that cannot be loaded', () => {
    it('starts in English when the chosen Thai chunk fails, without an empty page', async () => {
        window.localStorage.setItem('grant-locale', 'th')
        vi.spyOn(localeLoader, 'thai').mockRejectedValueOnce(new Error('chunk'))

        await expect(startI18n()).resolves.toBe(true)
        expect(document.documentElement.lang).toBe('en')
    })
    it('keeps English on the page and says in the switch that it failed', async () => {
        const loaded = {
            default: {
                common: { language: { label: 'ภาษา', english: 'English', thai: 'ไทย', loadFailed: '' } },
                operate: {},
                build: {},
                settings: {},
                errors: {},
                guide: {}
            }
        }
        const loader = vi
            .spyOn(localeLoader, 'thai')
            .mockRejectedValueOnce(new Error('chunk'))
            .mockResolvedValueOnce(loaded)

        await act(async () => {
            root.render(<LocaleSwitch />)
        })
        await settle()

        await act(async () => {
            container.querySelector<HTMLInputElement>('input[value="th"]')?.click()
        })
        await settle()

        expect(container.querySelector('[role="alert"]')?.textContent).toBe(
            'Thai could not be loaded. Try again.'
        )
        expect(document.documentElement.lang).toBe('en')
        expect(window.localStorage.getItem('grant-locale')).toBeNull()

        await act(async () => {
            container.querySelector<HTMLInputElement>('input[value="th"]')?.click()
        })
        await settle()

        expect(container.querySelector('[role="alert"]')).toBeNull()
        expect(container.querySelector('legend')?.textContent).toBe('ภาษา')
        expect(loader).toHaveBeenCalledTimes(2)
    })
})
