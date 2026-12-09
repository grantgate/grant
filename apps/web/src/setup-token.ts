// SPDX-License-Identifier: Apache-2.0
// The setup token arrives in the URL fragment (`/setup#token=…`), which never reaches a server or proxy log
// (12 D-12.24). It is kept for this tab only, through the sign-in round trip, and removed from the address bar.

const KEY = 'grant.setupToken'

export function takeSetupToken(
    location: Pick<Location, 'hash' | 'pathname' | 'search'>,
    storage: Pick<Storage, 'getItem' | 'setItem'>,
    replaceUrl: (url: string) => void
): string | null {
    const fromHash = new URLSearchParams(location.hash.replace(/^#/, '')).get('token')

    if (fromHash) {
        storage.setItem(KEY, fromHash)
        replaceUrl(`${location.pathname}${location.search}`)
        return fromHash
    }

    return storage.getItem(KEY)
}

export function forgetSetupToken(storage: Pick<Storage, 'removeItem'>) {
    storage.removeItem(KEY)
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
