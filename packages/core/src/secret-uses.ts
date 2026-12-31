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

function mayRead(
    { executor, mapping }: ProjectConfig['actions'][number],
    connectionId: string,
    name: string
) {
    const through = executor.connection

    // One not filled in, or a placeholder that an import fills in, may become this connection.
    if (through !== undefined && !through.startsWith('$') && through !== connectionId) return false

    return [...texts([executor.config, mapping])].some((text) => named(text)?.includes(name) ?? true)
}

/**
 * Over the given documents together, such as the published one and the open draft: an environment protected
 * in any of them is protected for the actions of each.
 */
export function secretUse(documents: readonly unknown[], connectionId: string, name: string): SecretUse {
    const configs = documents.map((document) => parseConfig(document).config)

    if (!configs.every((config) => config !== undefined)) return { read: true, protected: true }

    const reads = (action: ProjectConfig['actions'][number]) =>
        mayRead(action, connectionId.toLowerCase(), name)

    return {
        read: configs.some((config) => config.actions.some(reads)),
        protected: protectedScope(configs).actions.some(reads)
    }
}
