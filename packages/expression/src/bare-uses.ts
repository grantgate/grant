// SPDX-License-Identifier: Apache-2.0
// The plain case of a condition that fails over a null, for advice at publish: a name given straight to what
// fails on one, in a condition with nothing that could be its guard. Whatever is not plain is left unsaid.

import { compileCel, parseCel } from './cel.ts'
import type { ContextId } from './contexts.ts'
import { pathOf } from './mentioned.ts'

type Path = Array<string | number>
type Node = { op: string; args: unknown }

export interface BareUse {
    path: Path
    /** The function, method or operator it is given to. */
    by: string
}

const OPERATORS = new Set(['+', '-', '*', '/', '%', '-_', '<', '<=', '>', '>='])
const COMPREHENSIONS = new Set(['all', 'exists', 'exists_one', 'filter', 'map'])

const childrenOf = (value: unknown): Node[] =>
    Array.isArray(value)
        ? value.flatMap(childrenOf)
        : (value as Node)?.op === undefined
          ? []
          : [value as Node]

/**
 * The names that fail `source` where they are null, for some values of the others. `fixed` says that a name
 * can hold one value only, so that a condition taking it may never come to what else it reads.
 */
export function bareUses(source: string, context: ContextId, fixed: (path: Path) => boolean): BareUse[] {
    if (!compileCel(source, context).program) return []

    const names: Array<{ path: Path; key: string; by?: string; guard: boolean }> = []
    /** The variables of the comprehensions around, which are no names of the condition. */
    const bound: string[] = []
    /** A side of `&&`, `||` or `?:` names nothing: it may settle the answer whatever the names hold. */
    let settled = false

    /** `by` takes the node's value; `hidden`: it may not be looked at, so nothing is said of it. */
    function visit(node: Node, hidden: boolean, by?: string, guard = false) {
        const path = pathOf(node)

        if (path) {
            if (!bound.includes(path[0] as string)) {
                names.push({ path, key: JSON.stringify(path), ...(by && !hidden && { by }), guard })
            }
            return
        }

        const { op } = node

        if (op === 'call') {
            const [called, args] = node.args as [string, Node[]]
            const taker = called === 'has' || called === 'dyn' ? undefined : called

            for (const arg of args) visit(arg, hidden, taker, called === 'has')
        } else if (op === 'rcall') {
            const [method, receiver, args] = node.args as [string, Node, Node[]]
            const variable = COMPREHENSIONS.has(method) && args[0]?.op === 'id' ? String(args[0].args) : ''

            visit(receiver, hidden, method)
            if (variable) bound.push(variable)
            for (const arg of variable ? args.slice(1) : args) {
                visit(arg, hidden || variable !== '', method)
            }
            if (variable) bound.pop()
        } else {
            const branches = op === '&&' || op === '||' || op === '?:'
            const taker = OPERATORS.has(op) ? (op === '-_' ? '-' : op) : undefined
            const compares = op === '==' || op === '!=' || op === 'in'
            const skipped = hidden || op === '?:' || op === 'list' || op === 'map'

            for (const child of childrenOf(node.args)) {
                const before = names.length

                visit(child, skipped, taker, compares)
                if (branches && !hidden && names.length === before) settled = true
            }
        }
    }

    visit(parseCel(source) as Node, false)

    if (settled) return []

    return names.flatMap(({ path, key, by }, at) => {
        if (!by || names.findIndex((each) => each.key === key) !== at) return []

        const others = names.filter((each) => each.key !== key)
        const plain =
            // Every mention of it is such a use, and nothing asks about it or what it is under.
            names.every((each) => each.key !== key || each.by) &&
            !names.some((each) => each.guard && each.path.every((step, depth) => path[depth] === step)) &&
            // Two looks at one name can contradict each other.
            new Set(others.map((each) => each.key)).size === others.length &&
            !others.some((each) => fixed(each.path))

        return plain ? [{ path, by }] : []
    })
}
