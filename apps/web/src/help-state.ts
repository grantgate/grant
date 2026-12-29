// SPDX-License-Identifier: Apache-2.0
// Which text the drawer shows, and where the keyboard was when it was asked for. One drawer for the whole
// dashboard, which any `?`, the shortcut and the focus change.

import { useSyncExternalStore } from 'react'

export interface OpenHelp {
    /** The text shown, last; the ones it was reached from before it. */
    trail: string[]
    /** The modal dialog it was asked from: it has to be drawn in it, as all else there cannot be pressed. */
    host: HTMLDialogElement | null
    opener: HTMLElement | null
    /** Counts what was asked for, to move the focus to the drawer once for each. */
    asked: number
    /** The title to say aloud, where the text changed without the focus moving. */
    followed: boolean
    /** What was shown before a dialog borrowed the drawer: it is there again when the dialog goes. */
    under: OpenHelp | null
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
export const helpHost = () => open?.host ?? null

export function openHelp(topic: string, from: HTMLElement | null) {
    const host = from?.closest('dialog') ?? null
    // Another dialog borrows the drawer: what it showed until now is kept for its return.
    const under = !host ? null : open?.host === host ? open.under : open
    set({ trail: [topic], host, opener: from, asked: ++asked, followed: false, under })
}

export function linkHelp(topic: string) {
    if (open) set({ ...open, trail: [...open.trail, topic], asked: ++asked, followed: false })
}

export function backHelp() {
    if (open && open.trail.length > 1)
        set({ ...open, trail: open.trail.slice(0, -1), asked: ++asked, followed: false })
}

/**
 * The box that has the focus now, with the follow switch on: only where the drawer is, so that a dialog does
 * not take it by opening. The focus stays where it is.
 */
export function followHelp(topic: string, at: Element) {
    if (!open || !following || at.closest('dialog') !== open.host || open.trail.at(-1) === topic) return

    set({ ...open, trail: [topic], opener: at as HTMLElement, followed: true })
}

export function setFollowing(on: boolean) {
    following = on
    if (open) set({ ...open })
}

/**
 * Closed; the keyboard goes back to where it was asked from, unless it is at work elsewhere already. In a
 * dialog that borrowed the drawer, what was shown before is there again.
 */
export function closeHelp() {
    if (!open) return

    const { opener, under } = open
    const at = document.activeElement
    const inside = at === document.body || at?.closest('.helppanel') !== null
    set(under)
    if (!inside) return

    const back = opener?.isConnected ? opener : document.getElementById('main')
    back?.focus()
}

/** The page is left, and all that was asked of it with it. */
export function leaveHelp() {
    if (open) set({ ...open, under: null })
    closeHelp()
}

function without(layer: OpenHelp | null, dialog: HTMLDialogElement): OpenHelp | null {
    if (!layer) return null

    const under = without(layer.under, dialog)
    if (layer.host === dialog) return under

    return under === layer.under ? layer : { ...layer, under }
}

/** A dialog goes, and what was drawn in it with it. */
export function closeHelpIn(dialog: HTMLDialogElement) {
    const next = without(open, dialog)
    if (next !== open) set(next)
}
