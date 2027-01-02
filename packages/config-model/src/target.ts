// SPDX-License-Identifier: Apache-2.0
// What may be written as a channel's target (03 §10): one rule, asked where a draft is saved, a file is
// imported or exported, a configuration is published and a card is sent. It is not in the schema: a published
// revision that has such a target goes on being read. No sentence here holds the target, which may be the
// whole credential a webhook posts with.

import { said } from '@grantgate/words'
import { type ConfigIssue, configIssue } from './issues.ts'
import { field } from './json.ts'
import { PLACEHOLDER, VAR_NAME } from './primitives.ts'
import { holdsUrl } from './url.ts'

/** A Google Chat space's name. */
export const GOOGLE_CHAT_SPACE = /^spaces\/[A-Za-z0-9_-]+$/

/** As many as are told of one document. */
const MAX_TOLD = 100

/**
 * A channel that posts to an incoming-webhook URL: a `webhook` channel, or any other in webhook mode but
 * email, whose target is its addresses in any mode (03 §10.2, the connector SDK's ChannelTarget).
 */
// A channel without a `mode` takes its connection's (03 §10.1). Until connections are stored (S4), no
// connection says it is webhook-only and none defaults to webhook mode, so `mode` decides; when one can,
// this must read the mode it gives too.
export function postsToWebhook(channel: { kind: string; mode?: string | undefined }) {
    return channel.kind === 'webhook' || (channel.mode === 'webhook' && channel.kind !== 'email')
}

/** `url`: a URL or a part of one. `secret` and `space`: not what the channel's way of posting takes. */
export type TargetFault = 'url' | 'secret' | 'space'

/**
 * Why a channel may not be given its target; undefined where it may, or where nothing can be told: no target
 * yet, or an import's `${NAME}` still to be filled. The channel is read as loosely as a draft holds one, and
 * its target without the blanks around it, as the schema reads it.
 */
export function targetFault(channel: unknown): TargetFault | undefined {
    const written = field(channel, 'target')
    const target = typeof written === 'string' ? written.trim() : ''
    if (!target || PLACEHOLDER.test(target)) return undefined
    if (holdsUrl(target)) return 'url'

    const way = wayOf(channel)
    if (postsToWebhook(way)) return VAR_NAME.test(target) ? undefined : 'secret'

    return way.kind === 'google_chat' && !GOOGLE_CHAT_SPACE.test(target) ? 'space' : undefined
}

const refusals = {
    url: () =>
        said('CFG-611.url', {
            message:
                'The target holds a URL, which may be all it takes to post to the chat. Write the space’s name, such as spaces/AAAA, in its place. To post through the webhook instead, set “How it posts” to “Through an incoming webhook” and write the name of the secret that holds its URL. Where the URL was saved or shared, replace that webhook in the chat.'
        }),
    secret: () =>
        said('CFG-611.secret', {
            message:
                'The target of a webhook channel is the name of a secret, such as RELEASE_HOOK_URL. Write a name here, and keep the webhook URL under it: on the project’s Secrets page or the connection’s page.'
        }),
    space: () =>
        said('CFG-611.space', {
            message:
                'The target of a Google Chat app channel is a space name, such as spaces/AAAA. Copy it from the space’s URL.'
        })
}

/** How a channel posts, read as loosely as a draft holds it. */
function wayOf(channel: unknown) {
    const kind = field(channel, 'kind')
    const mode = field(channel, 'mode')

    return { kind: typeof kind === 'string' ? kind : '', mode: typeof mode === 'string' ? mode : '' }
}

/**
 * What to write in place of a URL fits the channel. One of Google Chat that posts as the app, as one without a
 * `mode` does, is told of a space, and how to post through a webhook instead.
 */
function urlRefusal(channel: unknown) {
    const way = wayOf(channel)
    if (postsToWebhook(way)) {
        return said('CFG-611.url_webhook', {
            message:
                'The target holds a URL, which may be all it takes to post to the chat. Write the name of the secret that holds the webhook URL in its place. Where the URL was saved or shared, replace that webhook in the chat.'
        })
    }

    if (way.kind === 'google_chat') return refusals.url()

    return said('CFG-611.url_other', {
        message:
            'The target holds a URL or a part of one, which may carry a key. Write where the channel posts without it. Where it was part of a webhook URL that was saved or shared, replace that webhook in the chat.'
    })
}

/** A target that is no text at all, which only a document written by hand can hold. */
const notText = (channel: unknown) =>
    holdsUrl(JSON.stringify(field(channel, 'target')) ?? '')
        ? urlRefusal(channel)
        : said('CFG-611.text', {
              message:
                  'The target is not text. Write where the channel posts as text: for a webhook, the name of the secret that holds its URL.'
          })

/**
 * The channels of a document that may be of any shape, each with where it is: one written as an object is read
 * by its values. A key that holds a URL is told by its place, so that no path repeats it.
 */
function channelsOf(document: unknown) {
    const found = field(document, 'channels')
    if (!found || typeof found !== 'object') return []

    return Object.entries(found).map(([key, channel], index) => {
        const at = Array.isArray(found) || holdsUrl(key) ? index : key

        return { at, id: field(channel, 'id') ?? (Array.isArray(found) ? undefined : key), channel }
    })
}

const warnings = {
    secret: () =>
        said('CFG-721.secret', {
            message:
                'This channel gets no cards: its target is not the name of a secret. Write a name, such as RELEASE_HOOK_URL, and keep the webhook URL under it.'
        }),
    space: () =>
        said('CFG-721.space', {
            message:
                'This channel gets no cards: its target is not a Google Chat space name. Write one such as spaces/AAAA.'
        })
}

export interface TargetCheck {
    /**
     * Whether what is newly written is being judged: a wrong shape that is no URL is refused too (CFG-611),
     * and so is a target that is not text. Without it, a wrong shape is warned of (CFG-721): that channel gets
     * no cards, and the rest works.
     */
    refuse?: boolean
    /** Documents whose targets stand as they are: one of them, on the channel of the same id, is not told of. */
    standing?: readonly unknown[]
}

/** The channels of a document, of whatever shape, whose target may not be what it is, at their places. */
export function targetIssues(
    document: unknown,
    { refuse = false, standing = [] }: TargetCheck = {}
): ConfigIssue[] {
    const written = ({ id, channel }: { id: unknown; channel: unknown }) =>
        JSON.stringify([id, field(channel, 'target')])
    const stood = new Set(standing.flatMap((each) => channelsOf(each).map(written)))
    const found: ConfigIssue[] = []

    for (const each of channelsOf(document)) {
        const target = field(each.channel, 'target')
        const fault = targetFault(each.channel)
        // `null` is no target yet, as an empty one is.
        const other = refuse && target !== undefined && target !== null && typeof target !== 'string'
        if ((!fault && !other) || stood.has(written(each))) continue
        const at = ['channels', each.at, 'target']

        if (!fault) found.push(configIssue(document, 'CFG-611', at, notText(each.channel)))
        else if (fault === 'url') found.push(configIssue(document, 'CFG-611', at, urlRefusal(each.channel)))
        else if (refuse) found.push(configIssue(document, 'CFG-611', at, refusals[fault]()))
        else found.push(configIssue(document, 'CFG-721', at, warnings[fault]()))

        if (found.length >= MAX_TOLD) break
    }

    return found
}
