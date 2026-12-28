// SPDX-License-Identifier: Apache-2.0
// A secret link token in the URL fragment: removed from the address bar before anything else is asked of the
// server, and kept for this tab only so that it can survive a sign-in round trip.

import { useEffect, useRef, useState } from 'react'

export interface TokenLocation {
    hash: string
    pathname: string
    search: string
}

export interface TakenToken {
    token: string | null
    /** False when the browser refused to store it for a sign-in round trip. */
    kept: boolean
}

/** The tab storage, read inside the helper's try: a browser that denies it throws on the property itself. */
type StorageAccess = () => Pick<Storage, 'getItem' | 'setItem'>
type ForgetAccess = () => Pick<Storage, 'removeItem'>

const replace = (url: string) => window.history.replaceState(null, '', url)

/** Reads `#token=…` once and removes it from the address bar; the token is then taken from the tab's storage. */
export function takeTabToken(
    key: string,
    location: TokenLocation,
    storage: StorageAccess,
    replaceUrl: (url: string) => void
): TakenToken {
    const fromHash = new URLSearchParams(location.hash.replace(/^#/, '')).get('token')

    if (fromHash) {
        replaceUrl(`${location.pathname}${location.search}`)
        try {
            storage().setItem(key, fromHash)
            return { token: fromHash, kept: true }
        } catch {
            return { token: fromHash, kept: false }
        }
    }

    try {
        return { token: storage().getItem(key), kept: true }
    } catch {
        return { token: null, kept: false }
    }
}

export function forgetTabToken(key: string, storage: ForgetAccess): void {
    try {
        storage().removeItem(key)
    } catch {
        // Storage is blocked: there is nothing left to forget.
    }
}

/** A tab token with a revision that moves only when the token or its storage state changes. */
export interface TabToken extends TakenToken {
    revision: number
}

/** The token of `key`, also taken again whenever a link pasted into the open page brings a new one. */
export function useTabToken(key: string): TabToken {
    const [taken, setTaken] = useState(() =>
        takeTabToken(key, window.location, () => window.sessionStorage, replace)
    )
    const [revision, setRevision] = useState(0)
    const current = useRef(taken)

    useEffect(() => {
        const listen = () => {
            const fragment = new URLSearchParams(window.location.hash.replace(/^#/, ''))
            if (!fragment.get('token')) return
            const next = takeTabToken(key, window.location, () => window.sessionStorage, replace)

            if (next.token === current.current.token && next.kept === current.current.kept) return
            const changedToken = next.token !== current.current.token
            current.current = next
            setTaken(next)
            if (changedToken) setRevision((at) => at + 1)
        }
        window.addEventListener('hashchange', listen)

        return () => window.removeEventListener('hashchange', listen)
    }, [key])

    return { ...taken, revision }
}
