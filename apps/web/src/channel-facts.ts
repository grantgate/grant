// SPDX-License-Identifier: Apache-2.0
// What the builder says of the channels of a document (03 §10): where each one posts, whether anything can
// reach it, and what sends there. The document is a draft: any part of it may be missing, or of the wrong
// shape.

import { postsToWebhook } from '@grantgate/config-model'
import type { TFunction } from 'i18next'
import type { ConnectionSummary, ConnectionView } from './api.ts'
import { isItemList, member } from './draft-document.ts'
import { asWritten, type Item, textOf } from './environment-facts.ts'

const listOf = (document: unknown, name: string): Item[] => {
    const list = member(document, name)

    return isItemList(list) ? list : []
}

export const channelItems = (document: unknown) => listOf(document, 'channels')

/** What a route is called wherever one is named: its name, else its id, else its place among the routes. */
export const routeName = (document: unknown, route: Item, t: TFunction<'build'>) =>
    textOf(route.name) ||
    textOf(route.id) ||
    t('routes.numbered', { number: listOf(document, 'routing').indexOf(route) + 1 })

/** Where it posts by a webhook's URL, which its target names a secret for (11 §9). */
export const byWebhook = (channel: Item) =>
    postsToWebhook({ kind: textOf(channel.kind), mode: textOf(channel.mode) })

/** What names the channel `id`: the default, routes, the `notify` of actions and card templates (03 §11). */
export function hearsOf(document: unknown, id: unknown) {
    if (typeof id !== 'string' || !id) return { isDefault: false, routes: [], actions: [], cards: 0 }
    const names = (list: unknown) => Array.isArray(list) && list.includes(id)

    return {
        isDefault: member(member(document, 'project'), 'defaultChannel') === id,
        routes: listOf(document, 'routing').filter((route) => names(route.channels)),
        actions: listOf(document, 'actions').filter((action) => {
            const notify = action.notify

            return Array.isArray(notify) && notify.some((entry) => names(member(entry, 'channels')))
        }),
        cards: listOf(document, 'cards').filter((card) => card.channel === id).length
    }
}

/**
 * Whether a card can get there, in the order the card job asks (apps/server/src/card-delivery.ts): the job
 * gives up without a connection that is there, turned on and posting to chats of the channel's kind.
 */
export type Reach =
    | 'ok'
    | 'unsent'
    | 'none'
    | 'gone'
    | 'off'
    | 'not_allowed'
    | 'other'
    | 'failing'
    | 'unchecked'

/** A secret every Google Chat connection has, which is no webhook's URL. */
export const KEY_SECRET = 'SERVICE_ACCOUNT_KEY'

/** The reasons a card cannot get to a channel at all. */
export const CUT_OFF: readonly Reach[] = ['unsent', 'none', 'gone', 'off', 'not_allowed', 'other']

export function reachOf(
    channel: Item,
    connections: readonly (ConnectionSummary & Pick<ConnectionView, 'projectMayUse'>)[],
    /** The kinds of connection this server can post cards with. */
    senders: ReadonlySet<string>
): Reach {
    if (!senders.has(textOf(channel.kind))) return 'unsent'
    if (!asWritten(channel.connection)) return 'none'
    const row = connectionOf(channel, connections)
    if (!row) return 'gone'
    if (row.status === 'disabled') return 'off'
    if (row.projectMayUse === false) return 'not_allowed'
    if (row.kind !== channel.kind) return 'other'
    if (row.status === 'error' || row.status === 'degraded') return 'failing'

    return row.status === 'pending' ? 'unchecked' : 'ok'
}

/** The connection it names, by an id written in either case, as the server matches them. */
export const connectionOf = <Row extends { id: string }>(channel: Item, connections: readonly Row[]) => {
    const id = textOf(channel.connection).toLowerCase()

    return connections.find((each) => each.id.toLowerCase() === id)
}

export type ChannelUse =
    | { kind: 'default' }
    | { kind: 'route' | 'action'; item: Item }
    | { kind: 'card'; event: string }

/** Everything that names it, which keeps it from being removed. */
export function channelUses(document: unknown, id: unknown): ChannelUse[] {
    const { isDefault, routes, actions } = hearsOf(document, id)
    const cards = listOf(document, 'cards').filter((card) => typeof id === 'string' && card.channel === id)

    return [
        ...(isDefault ? [{ kind: 'default' as const }] : []),
        ...routes.map((item) => ({ kind: 'route' as const, item })),
        ...actions.map((item) => ({ kind: 'action' as const, item })),
        ...cards.map((card) => ({ kind: 'card' as const, event: textOf(card.event) }))
    ]
}

export type UnreadKind = 'routes' | 'actions' | 'cards'

const readableList = (document: unknown, name: string, readable: (item: Item) => boolean) => {
    const list = member(document, name)

    return list === undefined || (isItemList(list) && list.every(readable))
}

/** The parts written so that a channel they name may be missed. */
export function channelsUnread(document: unknown): UnreadKind[] {
    const entries = ({ notify }: Item) =>
        notify === undefined ||
        (Array.isArray(notify) && notify.every((entry) => Array.isArray(member(entry, 'channels'))))

    return [
        ...(readableList(document, 'routing', (route) => Array.isArray(route.channels))
            ? []
            : ['routes' as const]),
        ...(readableList(document, 'actions', entries) ? [] : ['actions' as const]),
        ...(readableList(document, 'cards', () => true) ? [] : ['cards' as const])
    ]
}
