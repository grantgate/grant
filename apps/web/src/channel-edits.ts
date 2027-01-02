// SPDX-License-Identifier: Apache-2.0
// What the builder writes of a channel (03 §10): a new one, what was changed of one, and why a target cannot
// work. The id is made from the name once, as routes, actions and cards go by it.

import { postsToWebhook, type TargetFault, targetFault } from '@grantgate/config-model'
import { idFor } from './action-new.ts'
import { member } from './draft-document.ts'
import { asWritten, type Item, textOf } from './environment-facts.ts'

export type Mode = 'app' | 'webhook'

/** What the form holds of a channel. */
export interface Held {
    name: string
    connection: string
    kind: string
    mode: Mode
    target: string
    locale: string
    timezone: string
}

/** A channel as its form opens: what is written, or what holds where nothing is. */
export const heldOf = (channel: Item | undefined): Held => ({
    name: textOf(channel?.name),
    connection: textOf(channel?.connection),
    kind: textOf(channel?.kind),
    mode: channel?.mode === 'webhook' ? 'webhook' : 'app',
    target: textOf(channel?.target),
    locale: channel?.locale === undefined ? 'en' : asWritten(channel.locale),
    timezone: textOf(channel?.timezone)
})

export type TargetProblem = 'give' | 'url' | 'secret' | 'space'

/** Why nothing could be posted to `target`; a placeholder is filled in on import, and stands. */
export function targetProblem({ kind, mode, target }: Held): TargetProblem | undefined {
    const written = target.trim()

    return written ? targetFault({ kind, mode, target: written }) : 'give'
}

/**
 * Why a written target is not to be shown: it is not what its channel takes, so it may be a URL, a token or a
 * key. Undefined where it may be shown, or there is none.
 */
export function unshownTarget(channel: unknown): TargetFault | 'text' | undefined {
    const target = member(channel, 'target')
    if (target !== undefined && target !== null && typeof target !== 'string') return 'text'

    return targetFault(channel)
}

/** What puts such a target right, which fits how the channel posts: only a Chat app is told of a space. */
export function mendWord(fault: TargetFault | 'text', { kind, mode }: { kind?: unknown; mode?: unknown }) {
    if (fault === 'url') {
        if (postsToWebhook({ kind: textOf(kind), mode: textOf(mode) })) return 'channels.target.url'

        return kind === 'google_chat' ? 'channels.target.urlSpace' : 'channels.target.urlOther'
    }
    if (fault === 'secret') return 'channels.target.storedSecret'

    return fault === 'space' ? 'channels.target.storedSpace' : 'channels.target.storedText'
}

/**
 * The channel with what was changed in the form since it opened, and nothing else: what someone else changed
 * meanwhile stays. A value back at what holds by itself is left out, unless what is published writes it.
 */
export function changed(channel: Item, opened: Held, held: Held, published: Item | undefined): Item {
    const next: Item = { ...channel }
    const put = (key: keyof Held, value: string | undefined) => {
        if (held[key] === opened[key]) return
        if (value === undefined) delete next[key]
        else next[key] = value
    }
    const unsaid = (value: string, byDefault: string, key: string) =>
        value === byDefault && member(published, key) === undefined ? undefined : value

    put('name', held.name.trim())
    put('connection', held.connection)
    put('kind', held.kind)
    put('mode', unsaid(held.mode, 'app', 'mode'))
    put('target', held.target.trim())
    put('locale', unsaid(held.locale, 'en', 'locale'))
    put('timezone', held.timezone || undefined)

    return next
}

/** A new channel: only what is not what holds by itself. */
export function newChannel(held: Held, list: readonly Item[]) {
    return {
        id: idFor(held.name.trim(), list, 'channel'),
        name: held.name.trim(),
        kind: held.kind,
        connection: held.connection,
        target: held.target.trim(),
        ...(held.mode === 'webhook' && { mode: held.mode }),
        ...(held.locale !== 'en' && { locale: held.locale }),
        ...(held.timezone && { timezone: held.timezone })
    }
}

/** The default channel as it is written: `null` where none is, if what is published writes that. */
export const defaultWritten = (id: string, published: unknown) => {
    if (id) return id

    return member(member(published, 'project'), 'defaultChannel') === undefined ? undefined : null
}

/**
 * A configuration as it is printed to be read: each channel's target that may be a credential is left out,
 * `word` in its place. Only for what is shown, never for what goes back into a draft.
 */
export function printable(document: unknown, word: string) {
    const channels = member(document, 'channels')
    let left = false
    const without = (channel: unknown) => {
        if (!unshownTarget(channel)) return channel
        left = true

        return { ...(channel as object), target: word }
    }
    const next = Array.isArray(channels)
        ? channels.map(without)
        : channels && typeof channels === 'object'
          ? Object.fromEntries(Object.entries(channels).map(([key, channel]) => [key, without(channel)]))
          : channels

    return { shown: left ? { ...(document as object), channels: next } : document, left }
}
