// SPDX-License-Identifier: Apache-2.0
// The dashboard's languages (D-14): English is the fallback and is in the entry; Thai is its own chunk, read
// once someone chooses it or a Thai-preferring browser starts. The choice is kept in this browser, and the
// browser's languages decide until then.

import i18n from 'i18next'
import ICU from 'i18next-icu'
import { cloneElement, isValidElement, useSyncExternalStore } from 'react'
import { initReactI18next } from 'react-i18next'
import en from '../locales/en/index.ts'

export const LOCALES = ['en', 'th'] as const
export type Locale = (typeof LOCALES)[number]

const KEY = 'grant-locale'
const listeners = new Set<() => void>()
let active: Locale = 'en'
let thai: Promise<void> | undefined
let wanted = 0
let requested: Locale = 'en'

/** Whether the browser may choose Thai by itself. Every page is translated. */
export const THAI_FROM_BROWSER = true

/** Loaded separately so a test can hold or refuse the chunk. */
export const localeLoader = {
    thai: (): Promise<{ default: Record<string, object> }> => import('../locales/th/index.ts')
}

/** An element given a key where it has none. Not Children.toArray: that keeps React's warning on it. */
const withKey = (part: unknown, at: number) =>
    isValidElement(part) && part.key === null ? cloneElement(part, { key: `part-${at}` }) : part

/**
 * With an element among its values, a sentence comes back as a list of its parts, or as that element where it
 * is all the sentence says; `<Trans>` draws either in a list, which React wants keyed. Done here, for all.
 */
const keyed = {
    type: 'postProcessor',
    name: 'keyed',
    process: (said: unknown) => (Array.isArray(said) ? said.map(withKey) : withKey(said, 0)) as string
} as const

void i18n
    .use(ICU)
    .use(keyed)
    .use(initReactI18next)
    .init({
        resources: { en },
        lng: 'en',
        fallbackLng: 'en',
        supportedLngs: LOCALES,
        defaultNS: 'common',
        ns: Object.keys(en),
        initAsync: false,
        interpolation: { escapeValue: false },
        postProcess: keyed.name,
        returnNull: false
    })

// Before any page hears of the switch, so that one drawing on it writes its dates in the new language too.
i18n.on('languageChanged', (language) => {
    active = asLocale(language) ?? active
})

export { i18n }

declare module 'i18next' {
    interface CustomTypeOptions {
        defaultNS: 'common'
        keySeparator: '.'
        nsSeparator: ':'
        returnNull: false
        resources: typeof en
    }
}

const asLocale = (value: unknown): Locale | undefined =>
    typeof value === 'string' && (LOCALES as readonly string[]).includes(value)
        ? (value as Locale)
        : undefined

const picked = (): Locale | undefined => {
    try {
        return asLocale(window.localStorage.getItem(KEY))
    } catch {
        return undefined
    }
}

const spoken = () =>
    typeof navigator === 'undefined' ? [] : [navigator.language, ...(navigator.languages ?? [])]

/**
 * The first of the browser's languages that Grant has, by primary subtag. Thai is taken only while
 * `THAI_FROM_BROWSER` is on; every other browser gets English.
 */
export const browserLocale = (languages: readonly string[], allowThai = THAI_FROM_BROWSER): Locale => {
    for (const language of languages) {
        const primary = language.toLowerCase().split(/[-_]/)[0]

        if (primary === 'en') return 'en'
        if (primary === 'th' && allowThai) return 'th'
    }

    return 'en'
}

/** What the browser chooses, unless a language was picked here. */
export const localeOf = (choice: Locale | undefined, languages: readonly string[]): Locale =>
    choice ?? browserLocale(languages)

const shown = (locale: Locale) => {
    document.documentElement.lang = locale
    for (const listener of listeners) listener()
}

const loadThai = async () => {
    if (!thai) {
        thai = localeLoader
            .thai()
            .then(({ default: messages }) => {
                for (const [namespace, values] of Object.entries(messages)) {
                    i18n.addResourceBundle('th', namespace, values, true, true)
                }
            })
            .catch((error: unknown) => {
                // The next choice tries again; a failed chunk is not kept forever.
                thai = undefined
                throw error
            })
    }

    return thai
}

/** Switches the dashboard, loading Thai first when it is chosen; false when a later choice won. */
export async function chooseLocale(locale: Locale, persist = true): Promise<boolean> {
    const turn = ++wanted
    requested = locale
    // Before first paint the page already says which language it is waiting for.
    document.documentElement.lang = locale
    for (const listener of listeners) listener()

    if (locale === 'th') {
        try {
            await loadThai()
        } catch (error) {
            if (turn === wanted) {
                requested = active
                document.documentElement.lang = active
                for (const listener of listeners) listener()
                throw error
            }
            return false
        }
    }

    if (turn !== wanted) return false

    await i18n.changeLanguage(locale)
    shown(locale)

    if (persist) {
        try {
            window.localStorage.setItem(KEY, locale)
        } catch {
            // Storage may be blocked: the choice then holds until the page is left.
        }
    }

    return true
}

/**
 * The language of the page, from what was picked here or else the browser. A failed Thai chunk leaves
 * the page in English, and is forgotten so that the next choice tries it again.
 */
export const startI18n = async () => {
    try {
        return await chooseLocale(localeOf(picked(), spoken()), false)
    } catch {
        return chooseLocale('en', false)
    }
}

function subscribe(listener: () => void) {
    listeners.add(listener)

    return () => listeners.delete(listener)
}

export const useLocale = () => useSyncExternalStore(subscribe, () => active)

/** The latest choice, including one whose chunk is still being read. */
export const useRequestedLocale = () => useSyncExternalStore(subscribe, () => requested)

export const currentLocale = () => active
