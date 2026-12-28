// SPDX-License-Identifier: Apache-2.0
// What an action's `notify` entries tell besides the project's routing (03 D-03.6): every channel of an entry
// for each of its events, over all entries. One channel is added for one event, or taken away, without
// changing what else is told; an entry that cannot be shown is left as it is.

import { CARD_EVENTS, type CardEvent, LIMITS } from '@grantgate/config-model'
import { isObject } from './draft-document.ts'

export type RunEvent = Extract<CardEvent, `run.${string}`>
export const RUN_EVENTS = CARD_EVENTS.filter((each): each is RunEvent => each.startsWith('run.'))

export interface Entry {
    events: string[]
    channels: string[]
}

/** A list the schema takes: of one text or more, none empty. */
const texts = (value: unknown): value is string[] =>
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((each) => typeof each === 'string' && each.length > 0)

/** An entry a table can show whole: events of a run, channels by id, and nothing more. */
export const isEntry = (value: unknown): value is Entry =>
    isObject(value) &&
    Object.keys(value).every((key) => key === 'events' || key === 'channels') &&
    texts(value.events) &&
    value.events.every((each) => (RUN_EVENTS as string[]).includes(each)) &&
    texts(value.channels)

const cell = (event: string, channel: string) => `${event} ${channel}`

/** `event channel` for each thing the entries that can be shown tell. */
export const toldBy = (notify: readonly unknown[]) =>
    new Set(
        notify
            .filter(isEntry)
            .flatMap(({ events, channels }) =>
                events.flatMap((event) => channels.map((channel) => cell(event, channel)))
            )
    )

/** Whether all of a list, which holds something, is this one value. */
const only = (list: readonly string[], value: string) =>
    list.length > 0 && list.every((each) => each === value)

/** Into an entry of the event alone or of the channel alone, where one stands; else one of its own. */
function added(notify: readonly unknown[], event: string, channel: string) {
    const at = notify.findIndex(
        (each) => isEntry(each) && (only(each.events, event) || only(each.channels, channel))
    )
    const found = notify[at] as Entry | undefined
    if (!found) return [...notify, { events: [event], channels: [channel] }]
    const grown = only(found.events, event)
        ? { ...found, channels: [...found.channels, channel] }
        : { ...found, events: [...found.events, event] }

    return notify.map((each, index) => (index === at ? grown : each))
}

/** Out of every entry that tells it: the other events keep every channel, and this one every other. */
const taken = (notify: readonly unknown[], event: string, channel: string) =>
    notify.flatMap((each) => {
        if (!isEntry(each) || !each.events.includes(event) || !each.channels.includes(channel)) return [each]
        const events = each.events.filter((other) => other !== event)
        const channels = each.channels.filter((other) => other !== channel)

        return [
            ...(events.length ? [{ events, channels: each.channels }] : []),
            ...(channels.length ? [{ events: [event], channels }] : [])
        ]
    })

/** As few entries as tell the same: one for the events that go to the same channels. */
function together(notify: readonly unknown[]) {
    const told = toldBy(notify)
    const channels = [...new Set(notify.filter(isEntry).flatMap((each) => each.channels))]
    const groups = new Map<string, Entry>()

    for (const event of RUN_EVENTS) {
        const to = channels.filter((channel) => told.has(cell(event, channel)))
        if (!to.length) continue
        const key = JSON.stringify(to)
        const group = groups.get(key)
        if (group) group.events.push(event)
        else groups.set(key, { events: [event], channels: to })
    }

    return [...groups.values(), ...notify.filter((each) => !isEntry(each))]
}

/** `notify` with `channel` told of `event`, or told of it no more. */
export function withTick(notify: readonly unknown[], event: RunEvent, channel: string, on: boolean) {
    if (toldBy(notify).has(cell(event, channel)) === on) return [...notify]
    const next = on ? added(notify, event, channel) : taken(notify, event, channel)

    return next.length > LIMITS.notifyEntries ? together(next) : next
}
