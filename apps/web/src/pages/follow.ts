// SPDX-License-Identifier: Apache-2.0
// The item of a list that a page is about: by the id in its address, and followed by its key once it is shown,
// so that a change of its id, made here or by someone else, does not lose it.

import { useEffect, useRef } from 'react'
import { keyOf } from '../draft-document.ts'

/** Of two items with one id, as a merge may leave, the key of the one asked for. */
export const readAt = (search: Record<string, unknown>): { at?: string } =>
    typeof search.at === 'string' ? { at: search.at } : {}

/** Where the Cards page looks: at which message, in which channel, for which release type, on which chat. */
export const readCardsAt = (
    search: Record<string, unknown>
): { event?: string; channel?: string; type?: string; on?: string } => ({
    ...(typeof search.event === 'string' && { event: search.event }),
    ...(typeof search.on === 'string' && { on: search.on }),
    ...(typeof search.channel === 'string' && { channel: search.channel }),
    ...(typeof search.type === 'string' && { type: search.type })
})

export function useFollowed<Item extends Record<string, unknown>>(
    all: readonly Item[],
    id: string,
    at: string | undefined,
    /** Puts the id the item has now in the address, with its key where another has that id too. */
    rename: (id: string, at: string | undefined) => void
) {
    const held = useRef<{ id: string; key: string } | null>(null)
    const alike = all.filter((each) => each.id === id)
    const pressed = alike.find((each) => keyOf(each) === at)
    const followed =
        held.current?.id === id ? all.find((each) => keyOf(each) === held.current?.key) : undefined
    const item = pressed ?? followed ?? alike[0]
    if (item) held.current = { id, key: keyOf(item) as string }

    const now = typeof item?.id === 'string' && item.id !== '' ? item.id : id
    const twin = all.filter((each) => each.id === now).length > 1
    useEffect(() => {
        if (now !== id) rename(now, twin ? held.current?.key : undefined)
    })

    return {
        item,
        /** How many have the id of the address. */
        alike: alike.length,
        /** Shown as the first of them, none named. */
        first: pressed === undefined && item === alike[0],
        /** It was shown here, and is in the list no more. */
        gone: !item && held.current?.id === id
    }
}
