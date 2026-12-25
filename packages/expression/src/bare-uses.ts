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
    /** The function, method or operator it is given to; empty where it is the whole condition. */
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
 * What a name is that goes null: a yes or no, which `!`, a side of `&&` or `||`, the condition of `?:` and a
 * condition of it alone use; a list, which `in` looks into; or a read through an entry of a list, which fails
 * with the list whatever takes it, so that asking for it is no guard.
 */
export type Held = 'yes-or-no' | 'list' | 'entry'

/**
 * The names that fail `source` where they are null, for some values of the others. `fixed` says that a name
 * can hold one value only, so that a condition taking it may never come to what else it reads.
 */
export function bareUses(
    source: string,
    context: ContextId,
    fixed: (path: Path) => boolean,
    holds: (path: Path) => Held | undefined = () => undefined
): BareUse[] {
    if (!compileCel(source, context).program) return []

    const names: Array<{ path: Path; key: string; by?: string; guard: boolean }> = []
    /** The variables of the comprehensions around, which are no names of the condition. */
    const bound: string[] = []
    /** A side of `&&`, `||` or `?:` names nothing: it may settle the answer whatever the names hold. */
    let settled = false

    const held = (node: Node) => {
        const path = pathOf(node)

        return path && holds(path)
    }
    /** A yes or no, or its opposite: the condition of a `?:` that fails with it, whatever its sides are. */
    const decides = (node: Node) =>
        held(node) === 'yes-or-no' || (node.op === '!_' && held(node.args as Node) === 'yes-or-no')

    /** `by` takes the node's value; `hidden`: it may not be looked at, so nothing is said of it. */
    function visit(node: Node, hidden: boolean, by?: string, guard = false) {
        const path = pathOf(node)

        if (path) {
            if (!bound.includes(path[0] as string)) {
                const entry = holds(path) === 'entry'
                const used = entry ? (by ?? '') : by

                names.push({
                    path,
                    key: JSON.stringify(path),
                    ...(used !== undefined && !hidden && { by: used }),
                    guard: guard && !entry
                })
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
            const children = childrenOf(node.args)
            const decided = op === '?:' && decides(children[0] as Node)

            for (const [index, child] of children.entries()) {
                const before = names.length
                const kind = held(child)
                const condition = decided && index === 0
                const tested =
                    kind === 'yes-or-no' && (op === '!_' || op === '&&' || op === '||' || condition)
                // What is looked into is used, not compared.
                const searched = kind === 'list' && op === 'in' && index === 1
                const by = tested ? (op === '!_' ? '!' : op) : searched ? 'in' : taker
                const skipped = hidden || (op === '?:' && !condition) || op === 'list' || op === 'map'

                visit(child, skipped, by, compares && !searched)
                // Neither side of a `?:` settles what its condition has failed.
                if (branches && !decided && !hidden && names.length === before) settled = true
            }
        }
    }

    const whole = parseCel(source) as Node

    visit(whole, false, held(whole) === 'yes-or-no' ? '' : undefined)

    if (settled) return []

    return names.flatMap(({ path, key, by }, at) => {
        if (by === undefined || names.findIndex((each) => each.key === key) !== at) return []

        const others = names.filter((each) => each.key !== key)
        const plain =
            // Every mention of it is such a use, and nothing asks about it or what it is under.
            names.every((each) => each.key !== key || each.by !== undefined) &&
            !names.some((each) => each.guard && each.path.every((step, depth) => path[depth] === step)) &&
            // Two looks at one name can contradict each other.
            new Set(others.map((each) => each.key)).size === others.length &&
            !others.some((each) => fixed(each.path))

        return plain ? [{ path, by }] : []
    })
}

/** One side of the `||`s a condition is at its top, as far as it matters to a guard. */
export interface OrSide {
    /** The name the side is, or is the opposite of, with nothing else. */
    alone?: Path
    /** The name the side asks `== null` of, with nothing else. */
    isNull?: Path
    /** The names the side, or a part of the `&&` it is, asks `!= null` of. */
    notNull: Path[]
}

/** The name `node` compares with null by `op`. */
function againstNull(node: Node, op: '==' | '!=') {
    if (node.op !== op) return undefined

    const [left, right] = node.args as [Node, Node]
    const isNull = (side: Node) => side.op === 'value' && side.args === null

    return isNull(right) ? pathOf(left) : isNull(left) ? pathOf(right) : undefined
}

const split = (node: Node, op: '||' | '&&'): Node[] =>
    node.op === op ? (node.args as Node[]).flatMap((each) => split(each, op)) : [node]

/** The sides of the top `||` of a condition, which is itself the only one where it has none. */
export function orSides(source: string, context: ContextId): OrSide[] {
    if (!compileCel(source, context).program) return []

    return split(parseCel(source) as Node, '||').map((side) => {
        const alone = pathOf(side.op === '!_' ? (side.args as Node) : side)
        const isNull = againstNull(side, '==')
        const notNull = split(side, '&&').flatMap((part) => {
            const path = againstNull(part, '!=')

            return path ? [path] : []
        })

        return { ...(alone && { alone }), ...(isNull && { isNull }), notNull }
    })
}
