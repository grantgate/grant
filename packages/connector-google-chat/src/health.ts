// SPDX-License-Identifier: Apache-2.0
// What testing a Google Chat connection adds to the notifier's health (.plan/11 §20.10): the audience Chat's
// requests must carry, the spaces the app is in, and which channels send to each space and webhook checked.

import {
    type ChannelTarget,
    type ConnectionUses,
    type ConnectorContext,
    checkFailure,
    type HealthCheck,
    holdsUrl,
    said,
    VAR_NAME,
    type Words
} from '@grantgate/connector-sdk'
import { CHAT_API, type ChatClient, jsonObject, SPACE } from './client.ts'
import type { GoogleChatConfig } from './config.ts'

/** Distinct spaces and webhooks one test checks. */
export const MAX_TARGETS = 50
/** Pages of 100 spaces one test reads. */
const MAX_PAGES = 5
/** As often as a connection is tested (11 D-11.16). */
const TURN_MS = 15 * 60_000
/** Names given in one check; the rest are counted. */
const SPACES_NAMED = 20
const CHANNELS_NAMED = 10

const listed = (names: readonly string[], max: number) =>
    names.length > max ? `${names.slice(0, max).join(', ')} and ${names.length - max} more` : names.join(', ')

export interface Target extends ChannelTarget {
    /** The channels that send here, as project/channel. */
    usedBy: string[]
}

/** Whether a target is what its mode takes: the name of a secret, or of a space. */
export const takes = ({ mode, address }: ChannelTarget) =>
    mode === 'webhook' ? VAR_NAME.test(address) : SPACE.test(address)

/**
 * The id the notifier's health gives the check of a target. The id quotes only a target that is what its mode
 * takes: those that hold a URL share one, and so do the others.
 */
export const checkOf = (target: ChannelTarget) => {
    const { mode, address } = target
    const shown = holdsUrl(address) ? '(url)' : takes(target) ? address : '(unfit)'

    return `${mode === 'webhook' ? 'webhook' : 'space'}:${shown}`
}

/** A sentence said before what a failure says of itself: each named where it can be. */
export function led(
    lead: { message: string; words: Words },
    why: Pick<HealthCheck, 'message' | 'words'>
): Pick<HealthCheck, 'message' | 'words'> {
    const own = !why.words ? undefined : 'id' in why.words ? { message: [why.words] } : why.words

    return {
        message: `${lead.message} ${why.message}`,
        words: {
            message: [lead.words, ...(own?.message ?? [{ english: why.message }])],
            ...(own?.hint && { hint: own.hint })
        }
    }
}

/** One target for each space or webhook, however many channels send to it. */
export function targetsOf(uses: ConnectionUses | undefined): Target[] {
    const targets = new Map<string, Target>()

    for (const { mode, address, usedBy } of uses?.channels ?? []) {
        const id = checkOf({ mode, address })
        const known = targets.get(id)

        if (known) known.usedBy.push(usedBy)
        else targets.set(id, { mode, address, usedBy: [usedBy] })
    }

    return [...targets.values()]
}

/** At most `MAX_TARGETS` of them. Over that, a quarter of an hour's test starts where the one before ends. */
export function inTurn(targets: readonly Target[], now: Date): Target[] {
    if (targets.length <= MAX_TARGETS) return [...targets]

    const start = (Math.floor(now.getTime() / TURN_MS) * MAX_TARGETS) % targets.length

    return [...targets.slice(start), ...targets.slice(0, start)].slice(0, MAX_TARGETS)
}

/** Each check of a target, saying which channels send there. */
export function withChannels(checks: readonly HealthCheck[], targets: readonly Target[]): HealthCheck[] {
    const used = new Map(targets.map((target) => [checkOf(target), target.usedBy]))

    return checks.map((check) => {
        const channels = used.get(check.id)

        return channels ? withUsers(check, channels) : check
    })
}

/** A check with the channels that send to its target said after everything else of it. */
function withUsers(check: HealthCheck, channels: readonly string[]): HealthCheck {
    const more = channels.length - CHANNELS_NAMED
    const params = { channels: channels.slice(0, CHANNELS_NAMED), ...(more > 0 && { more }) }
    // The registry has both, with what is passed here.
    const users = said(
        (more > 0 ? 'google_chat.used_by_more' : 'google_chat.used_by') as 'google_chat.used_by',
        {
            params: params as never,
            hint: `Used by ${listed(channels, CHANNELS_NAMED)}.`
        }
    )
    const message = `${check.message} ${users.hint}`
    // Without names for the check's own sentences there is nothing to add this one to.
    if (!check.words) return { ...check, message }

    const own = 'id' in check.words ? { message: [check.words] } : check.words

    return {
        ...check,
        message,
        words: { message: own.message ?? [], hint: [...(own.hint ?? []), users.words] }
    }
}

/**
 * Whether the audience Grant takes is the one Google sends: an add-on's requests carry its HTTP endpoint URL,
 * a Chat app's its Cloud project number (which the settings already require).
 */
export function audienceCheck({ registration, audiences }: GoogleChatConfig, hookUrl: string): HealthCheck {
    const id = 'audience'
    const url = { url: hookUrl }

    if (registration === 'chat_app') {
        return {
            id,
            status: 'ok',
            ...said('google_chat.check.project_audience', {
                params: { audiences },
                message: `Requests are taken for project number ${audiences.join(', ')}: set Authentication Audience to Project Number in the Chat API configuration.`
            })
        }
    }

    return audiences.includes(hookUrl)
        ? {
              id,
              status: 'ok',
              ...said('google_chat.check.url_audience', {
                  params: url,
                  message: `Requests are taken for the audience ${hookUrl}: give exactly this as the HTTP endpoint URL in the Chat API configuration.`
              })
          }
        : {
              id,
              status: 'warn',
              ...said('google_chat.check.audience_without_url', {
                  params: url,
                  message: `Buttons and replies may be refused: Google sends an add-on’s requests with its HTTP endpoint URL as the audience, and Audiences does not have this connection’s, ${hookUrl}. Clear Audiences, or add that URL exactly.`
              })
          }
}

/** A space as people know it. Its name is whoever made it's: kept to one short line. */
function spaceName(space: unknown): string | undefined {
    const { name, displayName } = (space ?? {}) as { name?: unknown; displayName?: unknown }

    if (typeof name !== 'string' || !SPACE.test(name)) return undefined

    const shown =
        typeof displayName === 'string'
            ? Array.from(displayName.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim())
                  .slice(0, 60)
                  .join('')
            : ''

    return shown ? `${shown} (${name})` : name
}

/** The spaces and group chats the app is in, so that a channel can be given one of them. */
export async function spacesCheck(ctx: ConnectorContext, client: ChatClient): Promise<HealthCheck> {
    const id = 'spaces'
    const names: string[] = []
    let pageToken: string | undefined

    try {
        for (let page = 0; page < MAX_PAGES; page++) {
            // Out of time before asking: nothing is wrong with what was not asked for.
            if (ctx.signal.aborted) {
                if (names.length > 0) break

                return {
                    id,
                    status: 'ok',
                    ...said('google_chat.check.spaces_out_of_time', {
                        message: 'The spaces the app is in were not listed: this test ran out of time.'
                    })
                }
            }
            const query = new URLSearchParams({
                pageSize: '100',
                filter: 'spaceType = "SPACE" OR spaceType = "GROUP_CHAT"',
                ...(pageToken && { pageToken })
            })
            const response = await client.call('GET', `${CHAT_API}/spaces?${query}`, {
                operation: 'google_chat.spaces',
                what: 'the spaces the app is in'
            })
            const body = await jsonObject(response)

            if (!body) {
                return {
                    id,
                    status: 'warn',
                    ...said('google_chat.check.spaces_unreadable', {
                        message:
                            'Google Chat answered without a list of spaces: check for a proxy between Grant and chat.googleapis.com that changes responses.'
                    })
                }
            }
            const spaces = Array.isArray(body.spaces) ? body.spaces : []
            names.push(...spaces.map(spaceName).filter((name) => name !== undefined))
            pageToken = typeof body.nextPageToken === 'string' ? body.nextPageToken : undefined
            if (!pageToken) break
        }
    } catch (error) {
        const lead = said('google_chat.check.spaces_unlisted', {
            message: 'Grant could not list the spaces the app is in.'
        })

        return { id, status: 'warn', ...led(lead, checkFailure(error, id, ctx.log)) }
    }

    if (names.length === 0 && !pageToken) {
        return {
            id,
            status: 'ok',
            ...said('google_chat.check.in_no_space', {
                message:
                    'The app is in no space yet. In Google Chat, open each space that gets cards, choose Apps & integrations and add it.'
            })
        }
    }

    return { id, status: 'ok', ...spacesIn(names, Boolean(pageToken)) }
}

/** The spaces listed, and whether there are others that were not read. */
function spacesIn(names: string[], others: boolean) {
    const count = `${others ? 'more than ' : ''}${names.length} ${names.length === 1 ? 'space' : 'spaces'}`
    const more = names.length - SPACES_NAMED
    const what = `google_chat.check.${others ? 'in_over' : 'in'}${more > 0 ? '_more' : ''}`
    const params = {
        count: names.length,
        names: names.slice(0, SPACES_NAMED),
        ...(more > 0 && { more })
    }

    // The registry has each of these, with what is passed here.
    return said(what as 'google_chat.check.in', {
        params: params as never,
        message: `The app is in ${count}: ${listed(names, SPACES_NAMED)}.`
    })
}
