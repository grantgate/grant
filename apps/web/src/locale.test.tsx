// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The language switch and the language a page starts in.

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useTranslation } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    browserLocale,
    chooseLocale,
    currentLocale,
    i18n,
    localeLoader,
    localeOf,
    startI18n,
    THAI_FROM_BROWSER
} from './i18n.ts'
import { LocaleSwitch } from './locale-switch.tsx'

let container: HTMLElement
let root: Root

/** A page that hears of the switch through its words alone, and writes a date. */
function Dated({ onDraw }: { onDraw: (said: string) => void }) {
    const { i18n: used } = useTranslation()
    onDraw(`${used.language} ${currentLocale()}`)

    return null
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
    await chooseLocale('en', false)
    window.localStorage.clear()
    document.documentElement.lang = 'en'
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
})

describe('the language of the page', () => {
    it('takes a picked language, else Thai from a Thai-preferring browser, else English', () => {
        expect(localeOf('en', ['th-TH'])).toBe('en')
        expect(localeOf('th', ['en-US'])).toBe('th')
        expect(localeOf(undefined, ['fr-FR', 'th-TH'])).toBe('th')
        expect(localeOf(undefined, ['th-TH', 'en-US'])).toBe('th')
        expect(localeOf(undefined, ['en-US', 'th-TH'])).toBe('en')
        expect(localeOf(undefined, ['fr-FR', 'de-DE'])).toBe('en')

        expect(browserLocale(['en-US', 'th-TH'], true)).toBe('en')
        expect(browserLocale(['th-TH', 'en-US'], true)).toBe('th')
        expect(browserLocale(['thx'], true)).toBe('en')
        expect(browserLocale(['th-TH'])).toBe('th')
        expect(browserLocale(['th-TH'], false)).toBe('en')
        expect(THAI_FROM_BROWSER).toBe(true)
    })

    it('loads Thai only once someone chooses it', async () => {
        expect(i18n.hasResourceBundle('th', 'common')).toBe(false)

        await act(async () => {
            root.render(<LocaleSwitch />)
        })
        await vi.waitFor(() => expect(container.querySelector('input[value="th"]')).not.toBeNull())

        await act(async () => {
            container.querySelector<HTMLInputElement>('input[value="th"]')?.click()
        })
        await vi.waitFor(() => expect(i18n.language).toBe('th'))

        expect(i18n.hasResourceBundle('th', 'common')).toBe(true)
        expect(container.querySelector('legend')?.textContent).toBe('ภาษา')
        expect(window.localStorage.getItem('grant-locale')).toBe('th')
    })

    it('has the new language ready for a page that draws on the switch', async () => {
        const drawn: string[] = []
        await act(async () => root.render(<Dated onDraw={(said) => drawn.push(said)} />))
        await act(async () => {
            await chooseLocale('th', false)
        })
        await act(async () => {
            await chooseLocale('en', false)
        })

        expect(new Set(drawn)).toEqual(new Set(['en en', 'th th']))
    })

    it('starts in the language picked here, and keeps a change in this browser', async () => {
        window.localStorage.setItem('grant-locale', 'th')
        await startI18n()

        expect(i18n.language).toBe('th')
        expect(document.documentElement.lang).toBe('th')

        await act(async () => {
            root.render(<LocaleSwitch />)
        })
        await vi.waitFor(() => expect(container.querySelector('legend')?.textContent).toBe('ภาษา'))

        await act(async () => {
            container.querySelector<HTMLInputElement>('input[value="en"]')?.click()
        })
        await vi.waitFor(() => expect(i18n.language).toBe('en'))

        expect(i18n.language).toBe('en')
        expect(window.localStorage.getItem('grant-locale')).toBe('en')
    })

    it('starts in English where this browser keeps no language', async () => {
        const read = vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => {
            throw new DOMException('Storage is blocked.', 'SecurityError')
        })

        await expect(startI18n()).resolves.toBe(true)
        expect(document.documentElement.lang).toBe('en')
        read.mockRestore()
    })

    it('switches for this page where a choice cannot be kept', async () => {
        const write = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
            throw new DOMException('Storage is blocked.', 'SecurityError')
        })

        await act(async () => {
            root.render(<LocaleSwitch />)
        })
        await vi.waitFor(() => expect(container.querySelector('input[value="th"]')).not.toBeNull())

        await act(async () => {
            container.querySelector<HTMLInputElement>('input[value="th"]')?.click()
        })
        await vi.waitFor(() => expect(i18n.language).toBe('th'))

        expect(i18n.language).toBe('th')
        expect(window.localStorage.getItem('grant-locale')).toBeNull()
        write.mockRestore()
    })

    it('starts in Thai for a browser that prefers Thai', async () => {
        vi.stubGlobal('navigator', { language: 'th-TH', languages: ['th-TH'] })
        await startI18n()

        expect(i18n.language).toBe('th')
        expect(document.documentElement.lang).toBe('th')
    })

    it('lets a choice made by hand win over the browser', async () => {
        vi.stubGlobal('navigator', { language: 'th-TH', languages: ['th-TH'] })
        window.localStorage.setItem('grant-locale', 'en')
        await startI18n()

        expect(i18n.language).toBe('en')
        expect(document.documentElement.lang).toBe('en')

        vi.stubGlobal('navigator', { language: 'en-US', languages: ['en-US'] })
        window.localStorage.setItem('grant-locale', 'th')
        await startI18n()

        expect(i18n.language).toBe('th')
        expect(document.documentElement.lang).toBe('th')
    })

    it('gives every other browser English without reading the Thai chunk', async () => {
        vi.stubGlobal('navigator', { language: 'fr-FR', languages: ['fr-FR', 'de-DE'] })
        const thai = vi.spyOn(localeLoader, 'thai')
        await startI18n()

        expect(i18n.language).toBe('en')
        expect(document.documentElement.lang).toBe('en')
        expect(thai).not.toHaveBeenCalled()
    })
})
