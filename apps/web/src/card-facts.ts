// SPDX-License-Identifier: Apache-2.0
// What the Cards page reads of a draft (.plan/08 §7.0): which events Grant posts a card for, which of the
// project's cards it takes for each, and which channels it can post to. A draft may hold anything, as people
// edit the JSON too. `card-facts.test.ts` holds what is said here to what `core` does.

import { defaultCards, type Locale } from '@grantgate/card-model'
import type { CardEvent } from '@grantgate/config-model'
import { isItemList, member } from './draft-document.ts'
import { textOf } from './environment-facts.ts'

type Item = Record<string, unknown>

/** The events Grant posts a card for. Nothing posts one for `environment.frozen`. */
export const POSTED_EVENTS = [
    'release.ready',
    'release.failed',
    'run.awaiting_approval',
    'run.started',
    'run.finished'
] as const satisfies readonly CardEvent[]
export type PostedEvent = (typeof POSTED_EVENTS)[number]

export const isPosted = (event: unknown): event is PostedEvent =>
    (POSTED_EVENTS as readonly unknown[]).includes(event)

export const itemsAt = (document: unknown, name: string): Item[] => {
    const list = member(document, name)

    return isItemList(list) ? list : []
}

/** Written as something other than a list of items: not to be shown as none. */
export const unreadableList = (document: unknown, name: string) => {
    const written = member(document, name)

    return written !== undefined && !isItemList(written)
}

export interface CardScope {
    /** The channel it is written for; null for every channel without a card of its own. */
    channel: string | null
    /** The release types it is written for; none for every one. */
    types: string[]
}

/** What a card of the project is written for; undefined where that is written as something else. */
export function scopeOf(card: Item): CardScope | undefined {
    const channel = card.channel ?? null
    const types = card.releaseTypes ?? []

    if (channel !== null && typeof channel !== 'string') return undefined
    if (!Array.isArray(types) || !types.every((type) => typeof type === 'string')) return undefined

    return { channel, types }
}

/**
 * The project's card for an event in a channel for a release type, the most specific first, as the server
 * takes it; undefined where Grant's own is used. `channel` is null where the project has no channel.
 */
export function cardInForce(
    cards: readonly Item[],
    event: CardEvent,
    channel: string | null,
    type: string | null
): Item | undefined {
    const written = cards.flatMap((card) => {
        const scope = card.event === event ? scopeOf(card) : undefined

        return scope ? [{ card, ...scope }] : []
    })
    const forType = (each: CardScope) => type !== null && each.types.includes(type)
    const found =
        written.find((each) => each.channel === channel && forType(each)) ??
        written.find((each) => each.channel === null && forType(each)) ??
        written.find((each) => each.channel === channel && each.types.length === 0) ??
        written.find((each) => each.channel === null && each.types.length === 0)

    return found?.card
}

/**
 * The cards the project could write for an event that would be used in this channel for this release type:
 * those no card is written for yet, as publishing takes no two for one (CFG-213), and that nothing it has
 * comes before.
 */
export function scopesToWrite(
    cards: readonly Item[],
    event: CardEvent,
    channel: string | null,
    type: string | null
): CardScope[] {
    const channels = channel === null ? [null] : [null, channel]
    const types = type === null ? [[]] : [[], [type]]
    const written = cards.flatMap((card) => {
        const scope = card.event === event ? scopeOf(card) : undefined

        return scope ? [scope] : []
    })

    return channels
        .flatMap((each) => types.map((list) => ({ channel: each, types: list })))
        .filter((scope) => {
            const taken = written.some(
                (other) =>
                    other.channel === scope.channel &&
                    (scope.types.length === 0
                        ? other.types.length === 0
                        : other.types.includes(scope.types[0] as string))
            )
            const card = cardFor(event, scope, 'en')

            return !taken && cardInForce([...cards, card], event, channel, type) === card
        })
}

/**
 * A card of the project for an event, as Grant's own is in the locale, with nothing written of what leaving it
 * out says.
 */
export function cardFor(event: CardEvent, { channel, types }: CardScope, locale: Locale): Item {
    return {
        event,
        ...(channel !== null && { channel }),
        ...(types.length > 0 && { releaseTypes: types }),
        blocks: structuredClone(defaultCards(locale)[event].blocks)
    }
}

/**
 * Whether Grant can post a card to a channel as it is written: it posts to Google Chat only, through a
 * connection. A connection that is turned off or posts elsewhere is not seen here.
 */
export const canPost = (channel: Item) => channel.kind === 'google_chat' && textOf(channel.connection) !== ''

export const channelName = (channel: Item) => textOf(channel.name) || textOf(channel.id)

/** The project's cards for an event Grant does not post, or for none it knows: kept, and said. */
export const notPosted = (cards: readonly Item[]) => cards.filter((card) => !isPosted(card.event))
