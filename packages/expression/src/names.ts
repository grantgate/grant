// SPDX-License-Identifier: Apache-2.0
// Which names a CEL condition reads, and whether it can succeed without them, by CEL's own meaning: `&&`
// and `||` take one side's answer over the other's error, `?:` evaluates one branch, and `has()` and `in`
// ask without failing. The caller says which names are there. Where the walk cannot tell, the expression
// can be anything: it never says more than it knows.

import type { ASTNode } from '@marcbachmann/cel-js'
import { compileCel, parseCel } from './cel.ts'
import type { ContextId } from './contexts.ts'

export type Segment = string | number

/** `refused` is a name whose every look fails, `has()` too; `has()` of one that is `never` there is false. */
export type Presence = 'always' | 'sometimes' | 'never' | 'refused'

/**
 * Whether `path[length - 1]` is there to be read, given that everything before it is. A name that holds null
 * is there, and what is under it is not: `has()` answers false under a null, and fails under an absent key.
 * An `in` asks twice, and says so: `map`, whether what stands at the path is a map or a list, which `in`
 * fails on where it is not; and `name`, of the name looked for, which a list answers by its members. A
 * comprehension asks `range` of what it goes over, which fails on a null. `asked` is of a name that `has()`
 * or a comparison with null only asks about, which says nothing of what it holds.
 * `notNull` says that a comparison has ruled out null there: of what holds the name, and for `map` of what
 * is looked in.
 */
export type PresenceOf = (
    path: readonly Segment[],
    length: number,
    in_?: 'map' | 'name' | 'range' | 'asked',
    notNull?: boolean
) => Presence

export interface NameRead {
    path: Segment[]
    /** `path.slice(0, length)` is the name that may not be there, and `presence` is its. */
    length: number
    presence: 'sometimes' | 'never'
    /** By `has()` or `in`, which answer rather than fail: of a name nothing has, they are never true. */
    asked: boolean
    /** The name is what `in` looks in, and the trouble is that it is no map and no list. */
    lookedIn?: true
}

export interface NameJudgement {
    /** No evaluation of the expression can succeed. */
    fails: boolean
    /** Some evaluation may answer true: a condition that cannot, never matches. */
    canBeTrue: boolean
    /** The reads that can make it fail, and what is asked about that nothing has. */
    reads: NameRead[]
}

/** What a node can come to: a value that is no bool counts as both, and neither means it only fails. */
const TRUE = 1
const FALSE = 2
const EITHER = TRUE | FALSE

/** The reads that can make a node fail, joined without copying, so that a long chain stays linear. */
type Reads = NameRead | [Reads, Reads] | undefined

interface Outcome {
    can: number
    reads: Reads
}

/**
 * A name some guard asks about, with a bit for its being there and one for its holding no null. What guards
 * hold at a place is the bits together, so handing them down a chain copies no list of them.
 */
interface Guard {
    bit: bigint
    nullBit: bigint
    under: Map<Segment, Guard>
}

/**
 * What a node says of those bits. `truth` and `falsity` hold where the node answered so. `trueWithout` and
 * `falseWithout` say more: without such a name, or where it holds null, the node answers so and does not
 * fail. Only these vouch across `&&` and `||`, where a side that failed still counts: by the others two
 * sides could each vouch for the other's failure, and nothing would be said of either.
 */
interface Facts {
    truth: bigint
    falsity: bigint
    trueWithout: bigint
    falseWithout: bigint
}

/** Every bit, of an answer that never comes or always does: `false` is not true, whatever is there. */
const ALL = -1n
const NOTHING: Facts = { truth: 0n, falsity: 0n, trueWithout: 0n, falseWithout: 0n }

export type Node = { op: string; args: unknown }

/** Functions that evaluate all they are given: an argument that fails, fails the call. */
const STRICT = new Set(
    'size bool bytes double int uint string dyn timestamp duration startsWith endsWith contains lowerAscii upperAscii trim indexOf lastIndexOf substring matches split join json hex base64 at getDate getDayOfMonth getDayOfWeek getDayOfYear getFullYear getHours getMilliseconds getMinutes getMonth getSeconds replace glob semver semverCompare semverSatisfies timeOfDay'.split(
        ' '
    )
)
const STRICT_OPERATORS = new Set(['==', '!=', '<', '<=', '>', '>=', '+', '-', '*', '/', '%', 'in', '-_'])
export const COMPREHENSIONS = new Set(['all', 'exists', 'exists_one', 'filter', 'map'])

const join = (a: Reads, b: Reads): Reads => (a === undefined ? b : b === undefined ? a : [a, b])

const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && 'op' in value

/** The nodes in a node's arguments, however they are listed. */
export const childrenOf = (value: unknown): Node[] =>
    isNode(value) ? [value] : Array.isArray(value) ? value.flatMap(childrenOf) : []

/** A key written out, so that `a["b"]` reads the name `a.b`. A key worked out is no name. */
function keyOf(node: Node): Segment | undefined {
    if (node.op !== 'value') return undefined
    if (typeof node.args === 'string') return node.args

    return typeof node.args === 'bigint' ? Number(node.args) : undefined
}

/** `a.b["c"]` as what it is taken from, `a`, and the steps taken: `b`, `c`. */
export function chainOf(node: Node) {
    const steps: Segment[] = []
    let from = node

    for (;;) {
        if (from.op === '.') {
            const [object, field] = from.args as [Node, string]

            steps.push(field)
            from = object
        } else if (from.op === '[]') {
            const [object, index] = from.args as [Node, Node]
            const key = keyOf(index)

            if (key === undefined) break
            steps.push(key)
            from = object
        } else {
            break
        }
    }

    return { from, steps: steps.reverse() }
}

export function walkNames(ast: ASTNode, presenceOf: PresenceOf): NameJudgement {
    const guards: Guard = { bit: 0n, nullBit: 0n, under: new Map() }
    const asked: NameRead[] = []
    /** The variables of the comprehensions around the node being judged, each with how often. */
    const bound = new Map<string, number>()
    const held = new Map<Node, Facts>()
    let bits = 0

    /** The path of a chain on a namespace; undefined when it starts at a value or a bound variable. */
    function named(node: Node): Segment[] | undefined {
        const { from, steps } = chainOf(node)

        return from.op === 'id' && !bound.get(from.args as string)
            ? [from.args as string, ...steps]
            : undefined
    }

    /**
     * The bits of the name a guard asks about. Its `bit` vouches for no name above it: `has(a.b)` itself
     * fails without `a`, and two of them would otherwise vouch for each other.
     */
    function guardOf(path: readonly Segment[]): Guard {
        let guard = guards

        for (const segment of path) {
            let next = guard.under.get(segment)

            if (!next) {
                next = { bit: 1n << BigInt(bits++), nullBit: 1n << BigInt(bits++), under: new Map() }
                guard.under.set(segment, next)
            }
            guard = next
        }

        return guard
    }

    /** The name `x` of `x != null` and `x == null`. */
    function againstNull(node: Node): Segment[] | undefined {
        const [left, right] = node.args as [Node, Node]
        const isNull = (side: Node) => side.op === 'value' && side.args === null

        return isNull(right) ? named(left) : isNull(left) ? named(right) : undefined
    }

    /** What is known of that name where the answer is that it is not null. */
    function compared(node: Node): bigint {
        const path = againstNull(node)

        return path ? guardOf(path).nullBit : 0n
    }

    function factsOf(node: Node): Facts {
        if (node.op === 'value') {
            if (node.args === true) return { truth: 0n, falsity: ALL, trueWithout: ALL, falseWithout: 0n }

            return node.args === false
                ? { truth: ALL, falsity: 0n, trueWithout: 0n, falseWithout: ALL }
                : NOTHING
        }
        if (node.op === 'call') {
            const [name, args] = node.args as [string, Node[]]
            const path = name === 'has' && args[0] ? named(args[0]) : undefined

            if (!path) return NOTHING

            // True, it says too that what holds the name is no null; and under a null it answers false.
            const bit = guardOf(path).bit | guardOf(path.slice(0, -1)).nullBit

            return { ...NOTHING, truth: bit, falseWithout: bit }
        }
        if (node.op === 'in') {
            const [key, map] = node.args as [Node, Node]
            const path = named(map)
            const literal = keyOf(key)

            if (!path) return NOTHING

            // `in` fails on a null, so whatever it answers, what was looked in is none; and that vouches for
            // nothing.
            const there = guardOf(path).nullBit

            if (typeof literal !== 'string') return { ...NOTHING, truth: there, falsity: there }

            const { bit } = guardOf([...path, literal])

            return { ...NOTHING, truth: bit | there, falsity: there, falseWithout: bit }
        }
        if (node.op === '!=') {
            const bit = compared(node)

            return { ...NOTHING, truth: bit, falseWithout: bit }
        }
        if (node.op === '==') {
            const bit = compared(node)

            return { ...NOTHING, falsity: bit, trueWithout: bit }
        }
        if (node.op === '!_') {
            const of = facts(node.args as Node)

            return {
                truth: of.falsity,
                falsity: of.truth,
                trueWithout: of.falseWithout,
                falseWithout: of.trueWithout
            }
        }
        if (node.op === '&&' || node.op === '||') {
            const [a, b] = (node.args as [Node, Node]).map(facts) as [Facts, Facts]
            const and = node.op === '&&'

            return {
                truth: and ? a.truth | b.truth : a.truth & b.truth,
                falsity: and ? a.falsity & b.falsity : a.falsity | b.falsity,
                trueWithout: and ? a.trueWithout & b.trueWithout : a.trueWithout | b.trueWithout,
                falseWithout: and ? a.falseWithout | b.falseWithout : a.falseWithout & b.falseWithout
            }
        }
        if (node.op === '?:') {
            const [c, x, y] = (node.args as [Node, Node, Node]).map(facts) as [Facts, Facts, Facts]
            // Without a name the condition must still answer, and the branch it can then take as well.
            const answered = c.trueWithout | c.falseWithout

            return {
                truth: (c.truth | x.truth) & (c.falsity | y.truth),
                falsity: (c.truth | x.falsity) & (c.falsity | y.falsity),
                trueWithout: answered & (x.trueWithout | c.falseWithout) & (y.trueWithout | c.trueWithout),
                falseWithout: answered & (x.falseWithout | c.falseWithout) & (y.falseWithout | c.trueWithout)
            }
        }

        return NOTHING
    }

    function facts(node: Node): Facts {
        let known = held.get(node)

        if (!known) {
            known = factsOf(node)
            held.set(node, known)
        }

        return known
    }

    /** Whether a comparison with null has ruled it out of `path.slice(0, length)` here. */
    function notNull(path: readonly Segment[], length: number, holding: bigint): boolean {
        let guard: Guard | undefined = guards

        for (let at = 0; guard && at < length; at++) guard = guard.under.get(path[at] as Segment)

        return guard !== undefined && (holding & guard.nullBit) !== 0n
    }

    /** The name of `path` that nothing has, or else the first that may not be there under these guards. */
    function missing(path: Segment[], holding: bigint, how?: 'asked'): NameRead | undefined {
        let guard = guards.under.get(path[0] as Segment)
        let found: NameRead | undefined

        // The namespace itself is always there.
        for (let at = 1; at < path.length; at++) {
            const present = guard !== undefined && (holding & guard.nullBit) !== 0n

            guard = guard?.under.get(path[at] as Segment)

            const presence = presenceOf(path, at + 1, at + 1 === path.length ? how : undefined, present)

            // A guard vouches for what can be there, never for a name nothing has: two would otherwise
            // vouch for each other.
            if (presence === 'never' || presence === 'refused') {
                return { path, length: at + 1, presence: 'never', asked: false }
            }
            if (presence === 'sometimes' && (!guard || (holding & guard.bit) === 0n)) {
                found ??= { path, length: at + 1, presence, asked: false }
            }
        }

        return found
    }

    function read(path: Segment[], holding: bigint, how?: 'asked'): Outcome {
        const found = missing(path, holding, how)

        return { can: found?.presence === 'never' ? 0 : EITHER, reads: found }
    }

    /** `in` looks in what stands at `path.slice(0, length)`, and fails where that is no map and no list. */
    function lookIn(path: Segment[], length: number, holding: bigint): Outcome {
        const presence = presenceOf(path, length, 'map', notNull(path, length, holding))

        if (presence === 'always') return { can: EITHER, reads: undefined }

        const never = presence !== 'sometimes'

        return {
            can: never ? 0 : EITHER,
            reads: { path, length, presence: never ? 'never' : 'sometimes', asked: false, lookedIn: true }
        }
    }

    /** `has()` or `in`: what holds `path` is read, and its last name asked about. */
    function ask(path: Segment[], holding: bigint, by: 'has' | 'in'): Outcome {
        const holder = read(path.slice(0, -1), holding)
        const length = path.length - 1

        if (holder.can === 0) return holder

        let { reads } = holder

        if (by === 'in') {
            const map = lookIn(path, length, holding)

            reads = join(reads, map.reads)
            if (map.can === 0) return { can: 0, reads }
        }

        const presence = presenceOf(
            path,
            path.length,
            by === 'in' ? 'name' : 'asked',
            notNull(path, length, holding)
        )

        if (presence === 'refused') return read(path, holding)
        if (presence !== 'never') return { can: holder.can, reads }

        asked.push({ path, length: path.length, presence: 'never', asked: true })

        return { can: FALSE, reads }
    }

    /** All are evaluated, so any that fails, fails the whole. */
    function strict(nodes: Node[], holding: bigint): Outcome {
        let can = EITHER
        let reads: Reads

        for (const node of nodes) {
            const each = judge(node, holding)

            if (each.can === 0) can = 0
            reads = join(reads, each.reads)
        }

        return { can, reads }
    }

    /** What the walk does not know may evaluate any of its arguments, or none, and come to anything. */
    const anything = (nodes: Node[], holding: bigint): Outcome => ({
        can: EITHER,
        reads: strict(nodes, holding).reads
    })

    function both(node: Node, holding: bigint): Outcome {
        const [left, right] = node.args as [Node, Node]
        const and = node.op === '&&'
        // A side's error stands only when the other side does not settle the answer, so there the other
        // side is true (of `&&`) or false (of `||`), or has failed too. A name without which the other
        // side settles it, and does not fail, is vouched for.
        const open = and ? TRUE : FALSE
        const settled = and ? FALSE : TRUE
        const without = and ? 'falseWithout' : 'trueWithout'
        const a = judge(left, holding | facts(right)[without])
        const b = judge(right, holding | facts(left)[without])
        const stands = (other: Outcome) => (other.can & open) !== 0 || other.reads !== undefined

        return {
            can: (a.can & b.can & open) | ((a.can | b.can) & settled),
            reads: join(stands(b) ? a.reads : undefined, stands(a) ? b.reads : undefined)
        }
    }

    function comprehension(method: string, receiver: Node, args: Node[], holding: bigint): Outcome {
        const list = judge(receiver, holding)
        const [variable, first, second] = args as [Node, Node?, Node?]
        const name = variable.args as string

        bound.set(name, (bound.get(name) ?? 0) + 1)
        // The transform of `map(x, filter, transform)` runs only where the filter is true.
        const inside =
            method === 'map' && first && second
                ? {
                      reads: join(
                          judge(first, holding).reads,
                          judge(second, holding | facts(first).truth).reads
                      )
                  }
                : strict(args.slice(1), holding)
        bound.set(name, (bound.get(name) as number) - 1)

        const path = named(receiver)
        const over = path && presenceOf(path, path.length, 'range', notNull(path, path.length, holding))

        // The list may be empty, so what its body does is never certain.
        return list.can === 0 || over === 'never'
            ? { can: 0, reads: list.reads }
            : { can: EITHER, reads: join(list.reads, inside.reads) }
    }

    function call(node: Node, holding: bigint): Outcome {
        const [name, args] = node.args as [string, Node[]]

        if (name === 'has' && args[0]) {
            const path = named(args[0])

            return path && path.length > 1 ? ask(path, holding, 'has') : anything(args, holding)
        }
        if (name === 'pathsChanged') {
            const paths = read(['release', 'changedPaths'], holding)
            const rest = strict(args, holding)

            return { can: paths.can && rest.can, reads: join(paths.reads, rest.reads) }
        }

        return STRICT.has(name) ? strict(args, holding) : anything(args, holding)
    }

    function judge(node: Node, holding: bigint): Outcome {
        const op = node.op

        if (op === 'value') {
            return { can: node.args === true ? TRUE : node.args === false ? FALSE : EITHER, reads: undefined }
        }
        if (op === 'id') return { can: EITHER, reads: undefined }

        const tested = op === '==' || op === '!=' ? againstNull(node) : undefined

        if (tested) return read(tested, holding, 'asked')
        if (op === '.' || op === '[]') {
            const { from } = chainOf(node)

            // A key worked out: both it and what it is taken from are read, and no name follows.
            if (from === node) return strict(childrenOf(node.args), holding)

            const path = named(node)

            if (path) return read(path, holding)

            const value = judge(from, holding)

            return { can: value.can && EITHER, reads: value.reads }
        }
        if (op === '!_') {
            const { can, reads } = judge(node.args as Node, holding)

            return { can: ((can & TRUE) << 1) | ((can & FALSE) >> 1), reads }
        }
        if (op === '&&' || op === '||') return both(node, holding)
        if (op === '?:') {
            const [condition, then, otherwise] = node.args as [Node, Node, Node]
            const c = judge(condition, holding)
            const { truth, falsity } = facts(condition)
            const x = judge(then, holding | truth)
            const y = judge(otherwise, holding | falsity)
            const [first, second] = [(c.can & TRUE) !== 0, (c.can & FALSE) !== 0]

            return {
                can: (first ? x.can : 0) | (second ? y.can : 0),
                reads: join(c.reads, join(first ? x.reads : undefined, second ? y.reads : undefined))
            }
        }
        if (op === 'call') return call(node, holding)
        if (op === 'rcall') {
            const [name, receiver, args] = node.args as [string, Node, Node[]]

            if (COMPREHENSIONS.has(name) && args[0]?.op === 'id') {
                return comprehension(name, receiver, args, holding)
            }

            return STRICT.has(name)
                ? strict([receiver, ...args], holding)
                : anything([receiver, ...args], holding)
        }
        if (op === 'in') {
            const [key, map] = node.args as [Node, Node]
            const path = named(map)
            const literal = keyOf(key)

            // Of a namespace or of a name in one: asking is all that is done with the last name.
            if (path && typeof literal === 'string') return ask([...path, literal], holding, 'in')
            if (path) {
                const given = strict([key, map], holding)

                if (given.can === 0) return given

                const looked = lookIn(path, path.length, holding)

                return { can: looked.can, reads: join(given.reads, looked.reads) }
            }
        }

        return STRICT_OPERATORS.has(op) || op === 'list' || op === 'map'
            ? strict(childrenOf(node.args), holding)
            : anything(childrenOf(node.args), holding)
    }

    const outcome = judge(ast as Node, 0n)
    const reads: NameRead[] = []
    const rest: Reads[] = [outcome.reads]

    while (rest.length > 0) {
        const next = rest.pop()

        if (Array.isArray(next)) rest.push(next[1], next[0])
        else if (next) reads.push(next)
    }

    return { fails: outcome.can === 0, canBeTrue: (outcome.can & TRUE) !== 0, reads: [...reads, ...asked] }
}

/** The names of a condition that compiles; of one that does not, the compiler says what is wrong. */
export function judgeNames(source: string, context: ContextId, presenceOf: PresenceOf): NameJudgement {
    return compileCel(source, context).program
        ? walkNames(parseCel(source), presenceOf)
        : { fails: false, canBeTrue: true, reads: [] }
}
