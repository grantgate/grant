// SPDX-License-Identifier: Apache-2.0
// @vitest-environment happy-dom
// The language on the first paint: the head script marks the page, and Thai starts only after its chunk.

import { afterEach, describe, expect, it, vi } from 'vitest'
import page from '../index.html?raw'
import localeScript from '../public/locale.js?raw'
import { chooseLocale, i18n, localeLoader, startI18n } from './i18n.ts'

const runLocaleScript = () => new Function(localeScript)()
const loadedThai = {
    default: { common: {}, operate: {}, build: {}, settings: {}, errors: {}, guide: {} }
}

afterEach(async () => {
    await chooseLocale('en', false)
    window.localStorage.clear()
    document.documentElement.lang = 'en'
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
})

describe('the language of the first paint', () => {
    it('marks the page Thai before its chunk arrives, and starts only once it has', async () => {
        window.localStorage.clear()
        vi.stubGlobal('navigator', { language: 'th-TH', languages: ['th-TH'] })
        let finish: (value: typeof loadedThai) => void = () => {}
        const held = new Promise<typeof loadedThai>((resolve) => {
            finish = resolve
        })
        vi.spyOn(localeLoader, 'thai').mockReturnValueOnce(held)

        let started = false
        const starting = startI18n().then((done) => {
            started = true
            return done
        })

        expect(document.documentElement.lang).toBe('th')
        await Promise.resolve()
        expect(started).toBe(false)

        finish(loadedThai)
        await expect(starting).resolves.toBe(true)
        expect(i18n.language).toBe('th')
        expect(document.documentElement.lang).toBe('th')
    })

    it('is loaded in the head before the first paint, without an inline script', () => {
        const head = page.slice(page.indexOf('<head>'), page.indexOf('</head>'))

        expect(head).toContain('<script src="/locale.js"></script>')
        expect([...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((match) => match[1])).toEqual([
            '',
            '',
            ''
        ])
    })

    it('sets html lang from the browser or a kept choice before the page is drawn', () => {
        for (const [languages, kept, lang] of [
            [['th-TH'], null, 'th'],
            [['en-US'], null, 'en'],
            [['fr-FR', 'de-DE'], null, 'en'],
            [['th-TH'], 'en', 'en'],
            [['en-US'], 'th', 'th']
        ] as const) {
            window.localStorage.clear()
            if (kept) window.localStorage.setItem('grant-locale', kept)
            document.documentElement.lang = 'en'
            vi.stubGlobal('navigator', { language: languages[0], languages })

            runLocaleScript()

            expect(document.documentElement.lang, `${languages} / ${kept}`).toBe(lang)
        }
    })
})
