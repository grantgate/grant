// SPDX-License-Identifier: Apache-2.0
// What the builder writes of a channel (03 §10): a new one, what was changed of one, and why a target cannot
// work. The id is made from the name once, as routes, actions and cards go by it.

import { PLACEHOLDER, postsToWebhook } from '@grantgate/config-model'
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

/** A secret's name, as a configuration takes it (03 §11). */
const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/
/** A Google Chat space's name, as the connector takes it. */
const SPACE = /^spaces\/[A-Za-z0-9_-]+$/

export type TargetProblem = 'give' | 'url' | 'secret' | 'space'

/** Why nothing could be posted to `target`; a placeholder is filled in on import, and stands. */
export function targetProblem({ kind, mode, target }: Held): TargetProblem | undefined {
    const written = target.trim()
    if (!written) return 'give'
    // A URL may hold its own key: in no kind, and no way of posting, is one written into a configuration.
    if (written.includes('://')) return 'url'
    if (PLACEHOLDER.test(written)) return undefined
    if (postsToWebhook({ kind, mode })) return SECRET_NAME.test(written) ? undefined : 'secret'

    return kind === 'google_chat' && !SPACE.test(written) ? 'space' : undefined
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
