// SPDX-License-Identifier: Apache-2.0
// The theme a reader chose, kept under the key that public/theme.js reads before the first paint. The
// attribute on <html> is what is in force.

import { useSyncExternalStore } from 'react'

export type Theme = 'light' | 'dark' | 'system'

const KEY = 'grant-theme'
const listeners = new Set<() => void>()

const asTheme = (value: unknown): Theme => (value === 'light' || value === 'dark' ? value : 'system')

function apply(theme: Theme) {
    if (theme === 'system') delete document.documentElement.dataset.theme
    else document.documentElement.dataset.theme = theme

    // The colour of the browser's own bars, as public/theme.js sets it before the first paint.
    for (const meta of document.querySelectorAll<HTMLElement>('meta[data-ground]')) {
        const ground = meta.dataset.ground
        const used = theme === ground ? 'all' : 'not all'

        meta.setAttribute('media', theme === 'system' ? `(prefers-color-scheme: ${ground})` : used)
    }

    for (const listener of listeners) listener()
}

export function chooseTheme(theme: Theme) {
    apply(theme)

    try {
        if (theme === 'system') localStorage.removeItem(KEY)
        else localStorage.setItem(KEY, theme)
    } catch {
        // Storage may be blocked: the choice then holds until the page is left.
    }
}

/** Takes up a choice made in another tab. Returns what stops doing so. */
export function followOtherTabs() {
    const follow = (event: StorageEvent) => {
        // With no key, all of storage was cleared.
        if (event.key === KEY || event.key === null) apply(asTheme(event.newValue))
    }

    window.addEventListener('storage', follow)

    return () => window.removeEventListener('storage', follow)
}

function subscribe(listener: () => void) {
    listeners.add(listener)

    return () => listeners.delete(listener)
}

export const useTheme = () =>
    useSyncExternalStore(subscribe, () => asTheme(document.documentElement.dataset.theme))
