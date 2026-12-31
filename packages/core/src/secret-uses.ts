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

/**
 * Over the given documents together, such as the published one and the open draft: an environment protected
 * in any of them is protected for the actions of each.
 */
export function secretReads(documents: readonly unknown[]) {
    const read = documents.map((document) => parseConfig(document).config)
    const configs = read.filter((config) => config !== undefined)
    // What cannot be read may read anything, on the way to anywhere.
    const untold = configs.length < read.length
    const guarded = new Set(protectedScope(configs).actions)
    // Each action's settings are read here, once: a document may name thousands, and each is asked about.
    const actions = configs
        .flatMap((config) => config.actions)
        .map((action) => ({ ...readOf(action), guarded: guarded.has(action) }))
    const places = new Map(
        actions.flatMap(({ through: connectionId, names }) =>
            connectionId === undefined
                ? []
                : [...names].map((name) => [`${connectionId} ${name}`, { connectionId, name }] as const)
        )
    )

    return {
        /** Where an action names both the connection and the name it reads. */
        places: [...places.values()] as SecretPlace[],
        of(connectionId: string, name: string): SecretUse {
            if (untold) return { read: true, protected: true }
            const here = connectionId.toLowerCase()
            // An action whose connection is not filled in may become this one.
            const reading = actions.filter(
                (action) =>
                    (action.through === undefined || action.through === here) &&
                    (action.untold || action.names.has(name))
            )

            return { read: reading.length > 0, protected: reading.some((action) => action.guarded) }
        }
    }
}

export const secretUse = (documents: readonly unknown[], connectionId: string, name: string): SecretUse =>
    secretReads(documents).of(connectionId, name)
