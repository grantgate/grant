// SPDX-License-Identifier: Apache-2.0
// What the Cards page reads of a draft (.plan/08 §7.0): which events Grant posts a card for, which of the
// project's cards it takes for each, and which channels it can post to. A draft may hold anything, as people
// edit the JSON too. `card-facts.test.ts` holds what is said here to what `core` does.

import { defaultCards, type Locale } from '@grantgate/card-model'
import type { CardEvent } from '@grantgate/config-model'
import { isItemList, keyOf, member } from './draft-document.ts'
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

/** The messages Grant puts buttons on: a ready release's, and that of a run that ended. */
export const hasButtons = (event: string) => event === 'release.ready' || event === 'run.finished'

/** What each message is called, in the words of the builder. */
export const EVENT_WORDS = {
    'release.ready': 'cards.releaseReady',
    'release.failed': 'cards.releaseFailed',
    'run.awaiting_approval': 'cards.runAwaiting',
    'run.started': 'cards.runStarted',
    'run.finished': 'cards.runFinished'
} as const satisfies Record<PostedEvent, string>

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

/**
 * How a channel comes to be sent the message of an event, by the rules the server routes by: the project's
 * default channel takes what no route sends elsewhere; a route names a channel for any message, an action's
 * `notify` for the messages of its runs that it lists. A channel told that a run started is also told how it
 * ended, in that message, where the server edits it. `other`: only actions name it, and nothing of this comes.
 * Undefined where the draft does not say in a way that can be read.
 */
export function reachOf(
    document: unknown,
    channel: string,
    event: PostedEvent,
    type: string | null
): 'default' | 'named' | 'other' | 'nothing' | undefined {
    if (channel === '') return undefined
    if (member(member(document, 'project'), 'defaultChannel') === channel) return 'default'

    const names = (entries: unknown) =>
        isItemList(entries) &&
        entries.some((entry) => Array.isArray(entry.channels) && entry.channels.includes(channel))
    if (names(member(document, 'routing'))) return 'named'
    const notify = itemsAt(document, 'actions').map((action) => action.notify)
    const listed = (of: PostedEvent) =>
        notify.some(
            (entries) =>
                isItemList(entries) &&
                names(entries.filter((entry) => Array.isArray(entry.events) && entry.events.includes(of)))
        )
    if (event.startsWith('run.') && listed(event)) return 'named'
    // The start's message is edited where both cards say so and the channel can: a webhook cannot.
    const edits = (of: PostedEvent) =>
        (cardInForce(itemsAt(document, 'cards'), of, channel, type)?.updateMode ?? 'in_place') === 'in_place'
    const webhook = itemsAt(document, 'channels').some(
        (each) => each.id === channel && each.mode === 'webhook'
    )
    const ending = event === 'run.finished' && listed('run.started')
    if (ending && !webhook && edits('run.started') && edits('run.finished')) return 'named'
    if (unreadableList(document, 'routing') || unreadableList(document, 'actions')) return undefined

    return notify.some(names) ? 'other' : 'nothing'
}

/** How an item is named in the address of the Cards page: by its id, where no other has it. */
export const addressOf = (items: readonly Item[], item: Item) => {
    const id = textOf(item.id)

    return id && items.filter((each) => each.id === id).length === 1 ? id : (keyOf(item) as string)
}

/**
 * Where on the Cards page the card with `key` is the one shown: its message, in a channel and for a release
 * type where it is the one used, a channel that Grant can post to before one it cannot. Undefined where the
 * page shows it nowhere.
 */
export function cardAt(document: unknown, key: string) {
    const cards = itemsAt(document, 'cards')
    const card = cards.find((each) => keyOf(each) === key)
    if (!card || !isPosted(card.event)) return undefined

    const channels = itemsAt(document, 'channels')
    const types = itemsAt(document, 'releaseTypes').filter((each) => textOf(each.id) !== '')
    const posting = [...channels.filter(canPost), ...channels.filter((each) => !canPost(each))]
    for (const channel of posting.length > 0 ? posting : [undefined]) {
        for (const type of types.length > 0 ? types : [undefined]) {
            const used = cardInForce(cards, card.event, textOf(channel?.id) || null, textOf(type?.id) || null)
            if (used !== card) continue

            return {
                event: card.event,
                ...(channel && { channel: addressOf(channels, channel) }),
                ...(type && { type: addressOf(types, type) })
            }
        }
    }

    return undefined
}
