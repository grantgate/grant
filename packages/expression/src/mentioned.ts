// SPDX-License-Identifier: Apache-2.0
// Every name a condition mentions, wherever it stands. Unlike `judgeNames` (names.ts) this passes no
// judgement: a side of `||` or `&&` that the other side settles is listed like any other.

import { compileCel, parseCel } from './cel.ts'
import type { ContextId } from './contexts.ts'

type Path = Array<string | number>
type Node = { op: string; args: unknown }

export interface Mention {
    path: Path
    /** Only asked about, by `has()`, a comparison with null or `in` with a text written out: not taken. */
    asked: boolean
    /** Of those, only whether it is there, by `has()` or `in`, which answer true of a null too. */
    present?: true
}

const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && 'op' in value

/** A key written out, as `event['run']` has. */
const keyOf = (node: Node) =>
    node.op === 'value' && (typeof node.args === 'string' || typeof node.args === 'bigint')
        ? typeof node.args === 'string'
            ? node.args
            : Number(node.args)
        : undefined

/** The path of `a.b["c"]`; undefined for anything else, and for a key that is worked out. */
export function pathOf(node: Node): Path | undefined {
    if (node.op === 'id') return [node.args as string]
    if (node.op !== '.' && node.op !== '[]') return undefined

    const [object, step] = node.args as [Node, string | Node]
    const key = typeof step === 'string' ? step : keyOf(step)
    const path = key === undefined ? undefined : pathOf(object)

    return path && [...path, key as string | number]
}

/**
 * Each name a condition mentions, as far as it is written out, and once for each time: `event` of `[event]`
 * and of `event[x]`, `event.run.reason` of `has(event.run.reason)`, `event.actor.roles` of
 * `'roles' in event.actor`. What is only on the way to a longer name is not listed by itself. A
 * comprehension's variable is a name like any other. None for a condition that does not compile.
 */
export function mentionedNames(source: string, context: ContextId): Mention[] {
    if (!compileCel(source, context).program) return []

    const mentions: Mention[] = []
    const mention = (node: Node, asked: boolean) => {
        const path = pathOf(node)
        if (path) mentions.push({ path, asked })

        return path !== undefined
    }
    const visit = (value: unknown) => {
        if (Array.isArray(value)) {
            value.forEach(visit)
            return
        }
        if (!isNode(value) || mention(value, false)) return

        if (value.op === 'call') {
            const [name, args] = value.args as [string, Node[]]
            const path = name === 'has' && args[0] ? pathOf(args[0]) : undefined

            if (path) {
                mentions.push({ path, asked: true, present: true })
                return
            }
        }
        if (value.op === '==' || value.op === '!=') {
            const [left, right] = value.args as [Node, Node]
            const isNull = (side: Node) => side.op === 'value' && side.args === null

            if (isNull(right) && mention(left, true)) return
            if (isNull(left) && mention(right, true)) return
        }
        if (value.op === 'in') {
            const [item, map] = value.args as [Node, Node]
            const key = keyOf(item)
            const path = pathOf(map)

            // Of a list it asks for a value, not for a key: whoever reads this sees what stands there.
            if (typeof key === 'string' && path) {
                mentions.push({ path: [...path, key], asked: true, present: true })
                return
            }
        }

        visit(value.args)
    }

    visit(parseCel(source))

    return mentions
}
