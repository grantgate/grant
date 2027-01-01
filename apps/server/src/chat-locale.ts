// SPDX-License-Identifier: Apache-2.0
// The language of the channel an answer in chat is read in. It is that of the place, so it says nothing of
// what was asked about there: the same for what does not exist and for what is another organization's.

import type { Locale } from '@grantgate/card-model'
import { type Channel, connectionRefusal, type ProjectConfig, parseConfig } from '@grantgate/config-model'
import type { Clock } from '@grantgate/core'
import type { ConfigStore, ConnectionStore, InboundConnection } from '@grantgate/db'
import { within } from './within.ts'

export type ChannelReads = Pick<ConfigStore, 'listProjectsByChannel' | 'getPublished'> &
    Pick<ConnectionStore, 'getConnection'>

type Connection = Pick<InboundConnection, 'id' | 'orgId'>

/** Projects looked at for the language of one space, by slug: a channel of one past them is not seen. */
const LOOKED_AT = 10
/** How long an answer waits for the language before it is given in English. */
const WAIT_MS = 1000
/** How long the language of a space is kept, and of how many spaces at most. */
const KEPT_MS = 60_000
const KEPT_SPACES = 1000

const heldIn = (channels: readonly Channel[], connectionId: string, space: string) =>
    channels.filter((channel) => channel.connection === connectionId && channel.target === space)

/** The channels a card is sent to. One that nothing routes to says nothing of what a space is for. */
export function postingChannels({ channels, routing, actions, project }: ProjectConfig): Channel[] {
    const used = new Set([
        project.defaultChannel,
        ...routing.flatMap((route) => route.channels),
        ...actions.flatMap((action) => action.notify.flatMap((each) => each.channels))
    ])

    return channels.filter((channel) => used.has(channel.id))
}

/** The language these channels of the space agree on, or undefined where none of them is it. */
export function localeOf(
    channels: readonly Channel[],
    connectionId: string,
    space: string | undefined
): Locale | undefined {
    if (space === undefined) return undefined

    const [first, ...rest] = heldIn(channels, connectionId, space).map(({ locale }) => locale)

    return first === undefined ? undefined : rest.every((locale) => locale === first) ? first : 'en'
}

/**
 * The languages of the spaces, as one process has read them. A space's is that of the channels that post to it
 * in the published configurations of the projects that may use the connection; English where there is none or
 * they disagree. Where it cannot be read in time, it is the one last seen of the space, however long ago, and
 * English where none was. Nothing here throws.
 */
export function spaceLocales(store: ChannelReads, clock: Clock, waitMs = WAIT_MS) {
    /**
     * `locale` answers until `until`, and `last` where the space cannot be read. `order` is that of the reads
     * by when they began.
     */
    const read = new Map<string, { locale: Locale; until: number; order: number; last: Locale }>()
    /** The reads still waited for, shared by all who ask meanwhile. */
    const looking = new Map<string, Promise<Locale>>()
    let reads = 0
    const keyOf = ({ orgId, id }: Connection, space: string) => JSON.stringify([orgId, id, space])

    function held(connection: Connection, space: string) {
        const entry = read.get(keyOf(connection, space))

        return entry && entry.until > clock.now().getTime() ? entry.locale : undefined
    }

    async function look(connection: Connection, space: string) {
        const { id, orgId } = connection
        const order = ++reads
        const until = clock.now().getTime() + KEPT_MS
        const projects = await store.listProjectsByChannel(
            orgId,
            { connectionId: id, target: space },
            LOOKED_AT
        )
        const limits = await store.getConnection({ orgId }, id)
        const channels: Channel[] = []

        for (const project of projects) {
            // A project that may not use this connection posts nothing through it.
            if (!limits || connectionRefusal(limits, project.id, 'not_judged')) continue

            const published = await store.getPublished(project.id)
            const config = published && parseConfig(published.document).config

            channels.push(...(config ? postingChannels(config) : []))
        }

        const locale = localeOf(channels, id, space) ?? 'en'
        const key = keyOf(connection, space)

        // A slow read that ends after a later one has seen less than it.
        if ((read.get(key)?.order ?? 0) <= order) keep(key, { locale, until, order, last: locale })

        return locale
    }

    function keep(key: string, entry: NonNullable<ReturnType<typeof read.get>>) {
        // Anew at the end, so that the one dropped when there are too many is the one seen longest ago.
        read.delete(key)
        if (read.size >= KEPT_SPACES) read.delete(read.keys().next().value as string)
        read.set(key, entry)
    }

    /** Takes a read out of those waited for, unless another has taken its place. */
    function forget(key: string, reading: Promise<Locale> | undefined) {
        if (looking.get(key) === reading) looking.delete(key)
    }

    function begin(key: string, connection: Connection, space: string) {
        const reading = look(connection, space)
        const done = () => forget(key, reading)

        looking.set(key, reading)
        reading.then(done, done)

        return reading
    }

    return {
        /**
         * The language a pressed card's own channel has, which is read without a look at the space: kept for
         * when the space cannot be read, and never in place of a read of it.
         */
        seen(connection: Connection, space: string | undefined, locale: Locale) {
            if (space === undefined) return

            const key = keyOf(connection, space)
            const known = read.get(key) ?? { locale, until: 0, order: 0 }

            keep(key, { ...known, last: locale })
        },
        /** What was read a short while ago, else English: nothing is read for it. */
        kept(connection: Connection, space: string | undefined): Locale {
            return (space !== undefined && held(connection, space)) || 'en'
        },
        async of(connection: Connection, space: string | undefined, signal: AbortSignal): Promise<Locale> {
            if (space === undefined) return 'en'

            const key = keyOf(connection, space)
            let reading: Promise<Locale> | undefined

            try {
                const locale =
                    held(connection, space) ??
                    (await within(waitMs, signal, () => {
                        reading = looking.get(key) ?? begin(key, connection, space)
                        return reading
                    }))

                if (locale) return locale
            } catch {
                // Told as a read that gave no answer in time.
            }

            // Given up on, and it may never end: who asks next reads anew.
            forget(key, reading)
            return read.get(key)?.last ?? 'en'
        }
    }
}

export type SpaceLocales = ReturnType<typeof spaceLocales>
