// SPDX-License-Identifier: Apache-2.0
// The texts of one language, asked for the first time help is opened in it, and again after that has failed.

import { useEffect, useState } from 'react'
import type { HelpTexts } from './help-markdown.ts'
import type { Locale } from './i18n.ts'

/** Loaded separately so a test can hold or refuse the chunk. */
export const helpLoader: Record<Locale, () => Promise<{ default: HelpTexts }>> = {
    en: () => import('virtual:grant-help/en'),
    th: () => import('virtual:grant-help/th')
}

const read: Partial<Record<Locale, HelpTexts>> = {}

/** The texts, `'failed'`, or undefined while they are on their way. */
export function useHelpTexts(locale: Locale) {
    const [failed, setFailed] = useState<Locale>()
    const [, arrived] = useState(0)
    const texts = read[locale]

    useEffect(() => {
        if (texts || failed === locale) return

        let left = false
        helpLoader[locale]().then(
            ({ default: found }) => {
                read[locale] = found
                if (!left) arrived((was) => was + 1)
            },
            () => {
                if (!left) setFailed(locale)
            }
        )

        return () => {
            left = true
        }
    }, [locale, texts, failed])

    return {
        texts: texts ?? (failed === locale ? ('failed' as const) : undefined),
        retry: () => setFailed(undefined)
    }
}

/** For tests, which have each their own chunk to hold or refuse. */
export function forgetHelpTexts() {
    delete read.en
    delete read.th
}
