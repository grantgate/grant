// SPDX-License-Identifier: Apache-2.0
// What a project reads of one secret through one connection, which decides who may write its value. A secret
// reaches a request as `{{ secrets.NAME }}` in an action's settings, and a chat as the address a webhook
// channel names in its `target`. The two are asked apart: what an action reads says nothing of a channel.

import {
    type ProjectConfig,
    parseConfig,
    protectedScope,
    targetIsSecretName,
    VAR_NAME
} from '@grantgate/config-model'
import { parseTemplate } from '@grantgate/expression'

export interface SecretUse {
    /** An action reads it (`of`) or a webhook channel does (`channelOf`), or may: what cannot be told counts. */
    read: boolean
    /**
     * One of those actions is there for a protected environment. A channel belongs to no environment, so what
     * one reads is protected while any environment is, as every change to a channel then is (12 §17.1).
     */
    protected: boolean
}

/** The secrets a text names; undefined when it speaks of secrets and cannot be read. */
export function named(source: string): string[] | undefined {
    if (!source.includes('{{')) return []

    const { ast } = parseTemplate(source)

    if (!ast) return source.includes('secrets') ? undefined : []

    return ast.parts.flatMap((part) =>
        part.kind === 'interpolation' && part.path[0] === 'secrets' ? [String(part.path[1])] : []
    )
}

/** Every text of a JSON tree. */
function* texts(node: unknown): Generator<string> {
    if (typeof node === 'string') yield node
    else if (node !== null && typeof node === 'object') {
        for (const value of Object.values(node)) yield* texts(value)
    }
}

type Action = ProjectConfig['actions'][number]

/** The connection an action names; undefined while it is not filled in, or an import is yet to fill it in. */
const connectionOf = ({ executor: { connection } }: Action) =>
    connection?.startsWith('$') ? undefined : connection

/** The name a webhook channel reads its address under, and through which connection; undefined for others. */
export function addressOf(channel: ProjectConfig['channels'][number]) {
    // A placeholder an import is yet to fill in is no name.
    if (!targetIsSecretName(channel) || !VAR_NAME.test(channel.target)) return undefined
    const { connection, target } = channel

    return { through: connection?.startsWith('$') ? undefined : connection, name: target }
}

/** What an action's settings read: the names that can be told, and whether something of them cannot be. */
function readOf(action: Action) {
    const names = new Set<string>()
    let untold = false

    for (const text of texts([action.executor.config, action.mapping])) {
        const found = named(text)

        if (found) for (const name of found) names.add(name)
        else untold = true
    }

    return { through: connectionOf(action), names, untold }
}

/** A name read through a connection. */
export interface SecretPlace {
    connectionId: string
    name: string
}

/** By connection, or none where it is not filled in: whether a reading action reaches a protected one. */
type Readers = Map<string | undefined, boolean>

const note = (readers: Readers, through: string | undefined, guarded: boolean) =>
    readers.set(through, guarded || readers.get(through) === true)

/**
 * Over the given documents together, such as the published one and the open draft: an environment protected
 * in any of them is protected for the actions of each.
 */
export function secretReads(documents: readonly unknown[]) {
    const read = documents.map((document) => parseConfig(document).config)
    const configs = read.filter((config) => config !== undefined)
    // What cannot be read may read anything, on the way to anywhere.
    const unreadable = configs.length < read.length
    const scope = protectedScope(configs)
    const guarded = new Set(scope.actions)
    // Each action's settings are read here, once, and filed by name: there may be many documents and
    // thousands of names, and each name is asked about.
    const byName = new Map<string, Readers>()
    /** Of actions with a text that cannot be told, which may read any name. */
    const anyName: Readers = new Map()
    const places = new Map<string, SecretPlace>()

    for (const action of configs.flatMap((config) => config.actions)) {
        const { through, names, untold } = readOf(action)

        if (untold) note(anyName, through, guarded.has(action))

        for (const name of names) {
            const readers: Readers = byName.get(name) ?? new Map()
            byName.set(name, readers)
            note(readers, through, guarded.has(action))
            if (through !== undefined) places.set(`${through} ${name}`, { connectionId: through, name })
        }
    }

    const anyProtected = scope.environments.size > 0
    /** The connections webhook channels read each name through, undefined where an import is to fill one in. */
    const posted = new Map<string, Set<string | undefined>>()
    const channelPlaces = new Map<string, SecretPlace>()

    for (const channel of configs.flatMap((config) => config.channels)) {
        const read = addressOf(channel)
        // A channel with no connection gets no cards, so it reads nothing through any.
        if (!read || channel.connection === undefined) continue
        const { through, name } = read

        posted.set(name, (posted.get(name) ?? new Set()).add(through))
        if (through !== undefined) channelPlaces.set(`${through} ${name}`, { connectionId: through, name })
    }

    return {
        /**
         * Whether any environment is protected in any of the documents, or one of them cannot tell: what
         * guards every address a webhook channel may post to, whether one reads it yet or not.
         */
        anyProtected: unreadable || anyProtected,
        /** Where an action names both the connection and the name it reads. */
        places: [...places.values()],
        /** Where a webhook channel names both the connection and the name of its address. */
        channelPlaces: [...channelPlaces.values()],
        /** What webhook channels read of it: whether one posts, or may, to the address under this name. */
        channelOf(connectionId: string, name: string): SecretUse {
            if (unreadable) return { read: true, protected: true }
            const through = posted.get(name)
            const read =
                through !== undefined && (through.has(connectionId.toLowerCase()) || through.has(undefined))

            return { read, protected: read && anyProtected }
        },
        of(connectionId: string, name: string): SecretUse {
            if (unreadable) return { read: true, protected: true }
            const readers = byName.get(name)
            // An action whose connection is not filled in may become this one.
            const found = [connectionId.toLowerCase(), undefined].flatMap((through) => [
                readers?.get(through),
                anyName.get(through)
            ])

            return { read: found.some((each) => each !== undefined), protected: found.includes(true) }
        }
    }
}

export const secretUse = (documents: readonly unknown[], connectionId: string, name: string): SecretUse =>
    secretReads(documents).of(connectionId, name)
