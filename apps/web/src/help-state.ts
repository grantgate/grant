// SPDX-License-Identifier: Apache-2.0
// Which text the drawer shows, and where the keyboard was when it was asked for. One drawer for the whole
// dashboard, which any `?`, the shortcut and the focus change.

import { useSyncExternalStore } from 'react'

export interface OpenHelp {
    /** The text shown, last; the ones it was reached from before it. */
    trail: string[]
    opener: HTMLElement | null
    /** Counts what was asked for, to move the focus to the drawer once for each. */
    asked: number
    /** The title to say aloud, where the text changed without the focus moving. */
    followed: boolean
}

let open: OpenHelp | null = null
let following = false
let asked = 0
const listeners = new Set<() => void>()

const set = (next: OpenHelp | null) => {
    open = next
    for (const listener of listeners) listener()
}
const subscribe = (listener: () => void) => {
    listeners.add(listener)

    return () => listeners.delete(listener)
}

export const useHelp = () => useSyncExternalStore(subscribe, () => open)
export const useFollowing = () => useSyncExternalStore(subscribe, () => following)

export const isHelpOpen = () => open !== null

export function openHelp(topic: string, from: HTMLElement | null) {
    set({ trail: [topic], opener: from, asked: ++asked, followed: false })
}

export function linkHelp(topic: string) {
    if (open) set({ ...open, trail: [...open.trail, topic], asked: ++asked, followed: false })
}

export function backHelp() {
    if (open && open.trail.length > 1)
        set({ ...open, trail: open.trail.slice(0, -1), asked: ++asked, followed: false })
}

/** The box of the page that has the focus now, with the follow switch on: the focus stays where it is. */
export function followHelp(topic: string, at: Element) {
    if (!open || !following || at.closest('dialog') || open.trail.at(-1) === topic) return

    set({ ...open, trail: [topic], opener: at as HTMLElement, followed: true })
}

export function setFollowing(on: boolean) {
    following = on
    if (open) set({ ...open })
}

/** Closed; the keyboard goes back to where it was asked from, unless it is at work elsewhere already. */
export function closeHelp() {
    if (!open) return

    const { opener } = open
    const at = document.activeElement
    const inside = at === document.body || at?.closest('.helppanel') !== null
    set(null)
    if (!inside) return

    const back = opener?.isConnected ? opener : document.getElementById('main')
    back?.focus()
}
