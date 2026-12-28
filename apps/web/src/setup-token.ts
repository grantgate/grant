// SPDX-License-Identifier: Apache-2.0
// The setup token arrives in the URL fragment (`/setup#token=…`), which never reaches a server or proxy log
// (12 D-12.24). It is removed from the address bar at once; while the browser allows it, this tab keeps it so
// that a provider sign-in round trip can return to it, and it says so when the browser keeps nothing.

import { forgetTabToken, type TakenToken, takeTabToken, useTabToken } from './tab-token.ts'

const KEY = 'grant.setupToken'

export const useSetupToken = () => useTabToken(KEY)

export function takeSetupToken(
    location: Pick<Location, 'hash' | 'pathname' | 'search'>,
    storage: () => Pick<Storage, 'getItem' | 'setItem'>,
    replaceUrl: (url: string) => void
): TakenToken {
    return takeTabToken(KEY, location, storage, replaceUrl)
}

export function forgetSetupToken(storage: () => Pick<Storage, 'removeItem'>) {
    forgetTabToken(KEY, storage)
}

/** A URL name from an organization name: `Acme Platform` → `acme-platform`. */
export function slugify(name: string): string {
    return name
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48)
        .replace(/-+$/, '')
}
