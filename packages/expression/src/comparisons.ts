// SPDX-License-Identifier: Apache-2.0
// What a condition compares with what, and which names it takes for true or false, so that a caller that
// knows the types of names can say which never answer as written. Names are told apart from values as
// `judgeNames` tells them.

import { compileCel, parseCel } from './cel.ts'
import type { ContextId } from './contexts.ts'
import { COMPREHENSIONS, chainOf, childrenOf, type Node, type Segment } from './names.ts'

export type Operand =
    /** A name of a namespace, read by its written steps: `release.version["major"]`. */
    | { name: Segment[] }
    /** A value written out; a `uint` is its number. */
    | { literal: string | number | bigint | boolean | null }
    | { list: Operand[] }
    /** A call of a function or a method, by its name; of `size()`, what it counts, where that is a name. */
    | { call: string; of?: Segment[] }
    /** Anything else: a sum, a map, a bound variable, a name under a key worked out. */
    | { other: true }

export interface Comparison {
    op: '==' | '!=' | '<' | '<=' | '>' | '>=' | 'in'
    left: Operand
    right: Operand
}

const COMPARISONS = new Set(['==', '!=', '<', '<=', '>', '>=', 'in'])
const OTHER: Operand = { other: true }
/** The operators that take true or false from each of their sides. */
const CHOOSING = new Set(['&&', '||', '!_', '?:'])

function written(value: unknown): Operand {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return { literal: value }
    // Bytes; what is left are the numbers, of which a `uint` is one in a box.
    if (value instanceof Uint8Array) return OTHER

    const literal = typeof value === 'object' ? (value as { valueOf(): bigint }).valueOf() : value

    return { literal: literal as number | bigint }
}

function operandOf(node: Node, bound: ReadonlySet<string>): Operand {
    if (node.op === 'value') return written(node.args)
    if (node.op === 'list') return { list: (node.args as Node[]).map((each) => operandOf(each, bound)) }
    if (node.op === '-_') {
        const of = operandOf(node.args as Node, bound)

        return 'literal' in of && (typeof of.literal === 'number' || typeof of.literal === 'bigint')
            ? { literal: -of.literal }
            : OTHER
    }
    // A function, `['size', [x]]`, or a method, `['size', x, []]`.
    if (node.op === 'call' || node.op === 'rcall') {
        const [called, first] = node.args as [string, Node | Node[]]
        const target = node.op === 'call' ? (first as Node[])[0] : (first as Node)
        const counted = called === 'size' && target ? operandOf(target, bound) : undefined

        return { call: called, ...(counted && 'name' in counted && { of: counted.name }) }
    }

    const { from, steps } = chainOf(node)

    return from.op === 'id' && !bound.has(from.args as string)
        ? { name: [from.args as string, ...steps] }
        : OTHER
}

/** Every comparison of a condition that compiles; of one that does not, the compiler says what is wrong. */
export function comparisonsOf(source: string, context: ContextId): Comparison[] {
    if (!compileCel(source, context).program) return []

    const found: Comparison[] = []
    const walk = (node: Node, bound: ReadonlySet<string>) => {
        if (COMPARISONS.has(node.op)) {
            const [left, right] = node.args as [Node, Node]
            const op = node.op as Comparison['op']

            found.push({ op, left: operandOf(left, bound), right: operandOf(right, bound) })
        }
        if (node.op === 'rcall') {
            const [method, receiver, args] = node.args as [string, Node, Node[]]

            // The variable of a comprehension hides a namespace of its name inside it.
            if (COMPREHENSIONS.has(method) && args[0]?.op === 'id') {
                const inner = new Set([...bound, args[0].args as string])

                walk(receiver, bound)
                for (const each of args.slice(1)) walk(each, inner)

                return
            }
        }
        for (const child of childrenOf(node.args)) walk(child, bound)
    }

    walk(parseCel(source) as Node, new Set())

    return found
}

/** A name that stands where only true or false will do. */
export interface YesOrNoName {
    name: Segment[]
    /**
     * The condition fails for it whatever else holds: it is the whole condition, or what `!` or the test of
     * `?:` takes, or every side of `&&` or `||`, or both branches of `?:`, fail likewise.
     */
    fails: boolean
}

/**
 * The names of a condition that compiles which stand where only true or false will do: the condition itself,
 * and what its `&&`, `||`, `!` and `?:` take. A name anywhere else is not looked at. `cannot` says which of
 * them are never true or false.
 */
export function yesOrNoNames(
    source: string,
    context: ContextId,
    cannot: (name: Segment[]) => boolean
): YesOrNoName[] {
    if (!compileCel(source, context).program) return []

    const judged = (node: Node): { fails: boolean; names: YesOrNoName[] } => {
        if (!CHOOSING.has(node.op)) {
            const operand = operandOf(node, new Set())

            if (!('name' in operand)) return { fails: false, names: [] }

            const fails = cannot(operand.name)

            return { fails, names: [{ name: operand.name, fails }] }
        }

        const sides = childrenOf(node.args).map(judged)
        const all = (of: typeof sides) => of.every((side) => side.fails)
        // Whether the node fails for what a side does: `?:` needs its test whatever that holds and one of its
        // two branches, the others need a side only where no other of theirs can answer.
        const counts =
            node.op === '?:'
                ? [sides[0]?.fails === true, all(sides.slice(1)), all(sides.slice(1))]
                : sides.map(() => all(sides))

        return {
            fails: counts.includes(true),
            names: sides.flatMap((side, at) =>
                side.names.map(({ name, fails }) => ({ name, fails: fails && counts[at] === true }))
            )
        }
    }

    return judged(parseCel(source) as Node).names
}
