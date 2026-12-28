// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The choice made while the Thai chunk is still loading: the later one wins.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { chooseLocale, i18n, localeLoader } from './i18n.ts'

afterEach(async () => {
    await chooseLocale('en', false)
    window.localStorage.clear()
    document.documentElement.lang = 'en'
    vi.restoreAllMocks()
})

describe('a choice made while Thai loads', () => {
    it('lets a later choice win while the Thai chunk is still loading', async () => {
        let release!: (value: { default: Record<string, object> }) => void
        const held = new Promise<{ default: Record<string, object> }>((resolve) => {
            release = resolve
        })
        const loader = vi.spyOn(localeLoader, 'thai').mockReturnValueOnce(held)

        const thai = chooseLocale('th')
        expect(await chooseLocale('en')).toBe(true)
        release({ default: { common: {}, operate: {}, build: {}, settings: {}, errors: {}, guide: {} } })

        expect(await thai).toBe(false)
        expect(loader).toHaveBeenCalledTimes(1)
        expect(i18n.language).toBe('en')
        expect(document.documentElement.lang).toBe('en')
        expect(window.localStorage.getItem('grant-locale')).toBe('en')
    })
})
