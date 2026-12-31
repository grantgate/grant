// SPDX-License-Identifier: Apache-2.0
// What the actions of a project read of one secret through one connection, which decides who may write its
// value. A secret reaches a request only as `{{ secrets.NAME }}` in an action's settings.

import { type ProjectConfig, parseConfig, protectedScope } from '@grantgate/config-model'
import { parseTemplate } from '@grantgate/expression'

export interface SecretUse {
    /** An action reads it, or may: what cannot be told counts. */
    read: boolean
    /** One of those actions is there for a protected environment. */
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
    const guarded = new Set(protectedScope(configs).actions)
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

    return {
        /** Where an action names both the connection and the name it reads. */
        places: [...places.values()],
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
