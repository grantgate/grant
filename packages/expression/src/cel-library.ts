// SPDX-License-Identifier: Apache-2.0
// What Grant does to @marcbachmann/cel-js from inside, past what an expression may be refused for. It is
// written for 8.0.0, which is pinned exactly. On an update, check that:
// - a registered function is still called with the environment's evaluator as `this`;
// - every node but the root is still evaluated through that evaluator's `run`, and is the node of the checked
//   syntax tree, or one that a macro put around such nodes;
// - `||`, `&&` and the quantifiers still take a failure from the evaluator's `tryEval`;
// - a node still names its kind in `op` and holds its parts in `args`: a `[]` its key second, a call its name
//   and arguments, a method its name, receiver and arguments, and a macro's step is an `accuPush` where it
//   adds to a list;
// - a parameter of type `ast` still registers a macro, with `typeCheck`, `evaluate` and `async`;
// - `1u` still evaluates to an object of the class every `uint` is of;
// - a regex, the one thing whose cost grows faster than what it reads, still only runs in Grant's functions.
// cel.ts relies on two things more: `argTypes` on a checked call, and `start` and `end` on a node.

import { type ASTNode, type Environment, evaluate } from '@marcbachmann/cel-js'
import { MAX_STRING, re2 } from './functions.ts'
import { ExpressionError } from './issues.ts'

interface Node {
    op: string
    args: unknown
}

interface Evaluator {
    run(node: object, context: unknown): unknown
    tryEval(node: object, context: unknown): unknown
}

/** What a macro is given to check and to run its parts with. */
interface Checker {
    check(node: Node, context: unknown): unknown
    getType(name: string): unknown
}

interface Has {
    args: Node[]
    root: Node
    names: string[]
}

const CAPTURE = 'grant_evaluator'

let captured: Evaluator | undefined
/** How many nodes the guard has seen run, in this process. */
let seen = 0

const isNode = (value: unknown): value is Node =>
    typeof value === 'object' && value !== null && 'op' in value && 'args' in value

const isPlain = (value: unknown): value is Record<string, unknown> => {
    if (typeof value !== 'object' || value === null) return false

    const proto = Object.getPrototypeOf(value)

    return proto === Object.prototype || proto === null
}

/** What a map holds under `name`: nothing of any other value. */
function member(value: unknown, name: string): unknown {
    if (value instanceof Map) return value.get(name)

    return isPlain(value) && Object.hasOwn(value, name) ? value[name] : undefined
}

/**
 * has() as the library has it, but for two things: it is true of a map alone, where the library finds what a
 * time or a duration inherits, and no value is given a type on the way, as in a call that takes `dyn`.
 */
const hasMacro = ({ args }: { args: Node[] }) => ({
    args,
    async: false,
    typeCheck(checker: Checker, macro: Has, context: unknown) {
        const names: string[] = []
        let node = macro.args[0] as Node

        while (node.op === '.') {
            const [object, name] = node.args as [Node, string]
            names.unshift(name)
            node = object
        }

        if (names.length === 0 || node.op !== 'id') {
            throw new ExpressionError('EXP-120', 'has() invalid argument')
        }

        checker.check(node, context)
        macro.root = node
        macro.names = names

        return checker.getType('bool')
    },
    evaluate(evaluator: Evaluator, macro: Has, context: unknown) {
        let value = evaluator.run(macro.root, context)

        for (const [at, name] of macro.names.entries()) {
            value = member(value, name)

            // All but the last have to be there, as the library has it.
            if (value === undefined && at < macro.names.length - 1) {
                throw new ExpressionError('EXP-200', `No such key: ${name}`)
            }
        }

        return value !== undefined
    }
})

// ── The budget ─────────────────────────────────────────────────────────────────────────────────────
// The cost bound of cel.ts counts what is written. It cannot know how long a list built on the way is, or a
// text, so what an evaluation does is counted as it runs, in units of about what one node costs. No clock is
// read: the same expression over the same values is refused the same way. Evaluations do not nest.

/** What one evaluation may do. A unit takes up to about 100 ns, so all of them about a second at the worst. */
export const BUDGET = 10_000_000
/** The longest list an expression may build (.plan/07 §7). */
export const MAX_ITEMS = 10_000
/** A failure costs as much as many nodes, and `||` and `exists()` go on past one. */
const FAILURE_UNITS = 200
/** An item of a new list is kept, where most work is thrown away. */
const ITEM_UNITS = 4
/** How deep a value may be nested: going through one takes a stack frame for each level. */
const MAX_DEPTH = 256

/** What the running evaluation may still do. Outside one there is no limit. */
let left = Number.POSITIVE_INFINITY
/** Why it is refused, once it has passed a limit: nothing it does from then on gets an answer. */
let over: ExpressionError | undefined
/** The weight of each list and map it has been through. */
let weights: WeakMap<object, number> | undefined
/** The failures already charged for. */
const failures = new WeakSet<object>()
/** The patterns it has compiled. */
let patterns: Set<string> | undefined

/** `why` says what is wrong and what to do about it. */
function refuse(why: string): never {
    over ??= new ExpressionError('EXP-203', `Cost budget exceeded: ${why}`)

    throw over
}

const WORK =
    'the expression does more work than one evaluation may; use fewer or simpler patterns, or go through a shorter list or text'
const SEARCH =
    'the searches go through more text than one evaluation may; search a shorter text, such as the first line, or write patterns that share a part as one, with |'
const NESTED = `a value is nested more than ${MAX_DEPTH} deep; use a flatter one`
/** Of a RangeError: a stack that ran out, or another end of what can be worked with. */
const RANGE = 'a value is too large or nested too deeply to work with; use a smaller or flatter one'
const LIST = `a list would be longer than ${MAX_ITEMS} items; build a shorter one`
const TEXT = `a string would be longer than ${MAX_STRING} characters; build a shorter one`
const BYTES = `a bytes value would be longer than ${4 * MAX_STRING} bytes; build a shorter one`

/** Takes `units` from what the running evaluation may do, and refuses it once they are not there. */
export function charge(units: number, why = WORK): void {
    left -= units

    if (!(left >= 0)) refuse(why)
}

/**
 * V8 finds a needle of up to 250 characters in about one pass, and may try a longer one at every character.
 * Charged ahead of a search from the start of `text`; lastIndexOf() pays for any needle (strict.ts).
 */
export function chargeSearching(text: string, needle: string): void {
    if (needle.length > 200) charge((text.length * needle.length) / 64)
}

/** A flag that folds case: RE2 then goes through every character of a range when it compiles. */
const FOLDING = /\(\?[imsU-]*i/

/**
 * A search by RE2 takes up to the size of the pattern for each character, and is charged for that ahead of it,
 * whatever it turns out to take. Compiling one takes time for each character of the pattern, tens of
 * milliseconds at the worst, and is charged ahead too, as a pattern that does not compile is again each time.
 */
export function chargeSearch(pattern: string, characters: number): void {
    // A longer one is refused before it is compiled (functions.ts).
    const compiling = Math.min(pattern.length, 512) * (FOLDING.test(pattern) ? 8000 : 1000)

    if (!patterns?.has(pattern)) charge(compiling, SEARCH)

    const size = re2(pattern).programSize()

    patterns ??= new Set()
    patterns.add(pattern)
    charge(size * (16 + (characters >>> 2)), SEARCH)
}

/**
 * What it takes to go through `value`: every item and entry of it, counted each time it is reached, so that a
 * list that holds another twice weighs both. A getter is not run.
 */
function weight(value: unknown, depth = 0): number {
    if (typeof value === 'string') return 1 + (value.length >>> 4)
    if (typeof value !== 'object' || value === null) return 1

    weights ??= new WeakMap()

    let size = weights.get(value)

    if (size !== undefined) return size

    // Which ends a value that holds itself too.
    if (depth >= MAX_DEPTH) refuse(NESTED)

    size = 1
    const inner = (held: unknown) => weight(held, depth + 1)

    if (value instanceof Uint8Array) {
        size += value.length >>> 4
    } else if (Array.isArray(value)) {
        for (const item of value) size += inner(item)
    } else if (value instanceof Map) {
        for (const [key, item] of value) size += inner(key) + inner(item)
    } else if (isPlain(value)) {
        for (const key of Object.keys(value)) {
            size += inner(key) + inner(Object.getOwnPropertyDescriptor(value, key)?.value)
        }
    }

    weights.set(value, size)

    return size
}

/** What the node above does with a node's value, where that takes more than the node itself. */
type Use =
    /** The key of `[]`: of a kind that names one. */
    | 'key'
    /** Every item of it may be read. */
    | 'all'
    /** The right side of `in`: a list is read item by item, and of a map one key is looked up. */
    | 'searched'
    /** `size()`: the characters of a text are counted, and the keys of a map listed. */
    | 'size'
    /** Every character of it is read into something: `json()`. */
    | 'text'
    /** Ranged over: the keys of a map are listed first. */
    | 'keys'

const uses = new WeakMap<object, Use>()

const keyCount = (value: unknown) => (isPlain(value) ? Object.keys(value).length : 0)

function spend(use: Use, value: unknown): void {
    if (use === 'key') {
        checkKey(value)
    } else if (use === 'all' || (use === 'searched' && Array.isArray(value))) {
        charge(weight(value) - 1)
    } else if (use === 'keys') {
        charge(keyCount(value))
    } else if (use === 'searched') {
        // Nothing but the key, which is charged where it is.
    } else if (typeof value === 'string' || value instanceof Uint8Array) {
        charge(value.length)
    } else if (use === 'size') {
        charge(keyCount(value))
    }
}

/**
 * Holds what was made to the longest it may be, and charges for what it keeps in memory. `pushed` is a list
 * that one item was added to.
 */
function made(value: unknown, pushed: boolean): void {
    if (typeof value === 'string') {
        if (value.length > MAX_STRING) refuse(TEXT)

        charge(value.length >>> 1)
    } else if (Array.isArray(value)) {
        charge(pushed ? ITEM_UNITS : ITEM_UNITS * value.length)

        if (value.length > MAX_ITEMS) refuse(LIST)
    } else if (value instanceof Uint8Array) {
        if (value.length > 4 * MAX_STRING) refuse(BYTES)

        charge(value.length >>> 1)
    }
}

/** The calls of json(), whose result nothing else holds to any length. */
const parsers = new WeakSet<object>()

/** Holds everything in what json() read to the lengths of what is built, without a stack frame a level. */
function parsed(value: unknown): void {
    const open: [value: unknown, depth: number][] = [[value, 0]]

    for (let next = open.pop(); next; next = open.pop()) {
        const [held, depth] = next

        // Its texts are no longer than the one it read.
        if (typeof held === 'object' && held !== null) {
            const items = Object.values(held)

            if (depth >= MAX_DEPTH) refuse(NESTED)
            if (items.length > MAX_ITEMS) refuse(LIST)

            // A list or a map of its own takes more memory than what is in it.
            charge(ITEM_UNITS * (4 + items.length))

            for (const item of items) open.push([item, depth + 1])
        }
    }
}

/** The nodes that can give what was not there before. */
const MAKING = new Set(['+', 'call', 'rcall', 'list', 'accuPush'])

/** Adds to `env` what the rest of this file needs, and the has() that `grant_has` names. */
export function registerInternals(env: Environment): Environment {
    return env
        .registerFunction(`${CAPTURE}(): bool`, function (this: unknown) {
            captured = this as Evaluator

            return true
        })
        .registerFunction('grant_has(ast): bool', hasMacro)
}

/** The class of a `uint`, which the library does not export and whose name a bundler may change. */
const UINT: object = Object.getPrototypeOf(evaluate('1u'))

/** The kinds a key may be of. A list reads as the text of its items, `["__proto__"]` as that name. */
function checkKey(key: unknown): void {
    if (key === '__proto__') {
        throw new ExpressionError('EXP-200', 'No such key: __proto__')
    }

    // A `uint` is the one number the library holds as an object.
    const uint = typeof key === 'object' && key !== null && Object.getPrototypeOf(key) === UINT

    if (!uint && !['string', 'number', 'bigint', 'boolean'].includes(typeof key)) {
        throw new ExpressionError('EXP-121', 'A key is text, a number or a bool')
    }
}

/**
 * Has the evaluator of `env` pass every node it runs by Grant, which counts what it does, holds what it makes
 * to a length and refuses a computed key that is none: what stands between `[` and `]` is compiled as written,
 * so that its type is still checked.
 */
export function guard(env: Environment): Evaluator {
    captured = undefined
    env.parse(`${CAPTURE}()`)({})

    const evaluator = captured as Evaluator | undefined

    if (!evaluator) {
        throw new Error('The CEL library no longer hands its evaluator to a function it calls')
    }

    const { run, tryEval } = evaluator

    evaluator.run = function (this: Evaluator, node, context) {
        seen += 1
        charge(1)

        let value: unknown

        try {
            value = run.call(this, node, context)
        } catch (error) {
            // join() and replace() hold their own results to a length: past that is past a limit too.
            if (error instanceof ExpressionError && error.code === 'EXP-203') over ??= error
            // As is a stack that ran out, which `||` would go on past.
            if (error instanceof RangeError) refuse(RANGE)

            // Every node above throws it on: it is one failure.
            if (error !== over && typeof error === 'object' && error !== null && !failures.has(error)) {
                failures.add(error)
                charge(FAILURE_UNITS)
            }

            throw error
        }

        const use = uses.get(node)
        const { op } = node as Node

        if (parsers.has(node)) parsed(value)
        if (use !== undefined) spend(use, value)
        if (MAKING.has(op)) made(value, op === 'accuPush')

        return value
    }

    evaluator.tryEval = function (this: Evaluator, node, context) {
        const result = tryEval.call(this, node, context)

        // No `||` and no `exists()` goes on past a limit.
        if (over) throw over

        return result
    }

    return evaluator
}

/** The operators that read what is on both sides of them, or on their one side. */
const OPERATORS = new Set(['!=', '==', 'in', '+', '-', '*', '/', '%', '<', '<=', '>', '>=', '!_', '-_'])
/** The macros that range over their receiver, when their first argument is the name of each item. */
const RANGING = new Set(['all', 'exists', 'exists_one', 'filter', 'map'])
/** The calls that give their argument back, or read none of it. */
const PASSING = new Set(['dyn', 'grant_has'])

/** Marks on a checked program what each node does with the values under it. */
export function markProgram(node: unknown): void {
    if (Array.isArray(node)) {
        node.forEach(markProgram)
        return
    }

    if (!isNode(node)) return

    const { op, args } = node
    const use = (child: unknown, as: Use) => {
        if (isNode(child)) uses.set(child, as)
    }

    if (op === '[]') {
        use((args as Node[])[1], 'key')
    } else if (op === 'call') {
        const [name, given] = args as [string, Node[]]

        if (!PASSING.has(name)) for (const child of given) use(child, name === 'size' ? 'size' : 'all')
    } else if (op === 'rcall') {
        const [name, receiver, given] = args as [string, Node, Node[]]

        if (name === 'json') parsers.add(node)

        if (RANGING.has(name) && given[0]?.op === 'id') {
            use(receiver, 'keys')
        } else {
            use(receiver, name === 'size' ? 'size' : name === 'json' ? 'text' : 'all')
            for (const child of given) use(child, 'all')
        }
    } else if (OPERATORS.has(op)) {
        for (const child of [args].flat()) use(child, 'all')
        if (op === 'in') use((args as Node[])[1], 'searched')
    }

    markProgram(args)
}

/**
 * Runs a checked program of a guarded environment under the budget, and refuses the answer should the guard
 * have seen none of it: what is not watched has no limits. The root alone is not run through the evaluator.
 */
export function guarded<T>(root: ASTNode, evaluate: () => T): T {
    const before = seen
    left = BUDGET

    try {
        const value = evaluate()
        const unseen = seen === before && [(root as Node).args].flat(2).some(isNode)

        if (unseen || value instanceof Promise) {
            throw new ExpressionError(
                'EXP-203',
                'The expression could not be held to its limits, so it is refused; write it more simply'
            )
        }

        if (parsers.has(root)) parsed(value)

        // What is given back is gone through by whoever asked.
        made(value, false)
        charge(weight(value))

        // Passed on the way, and taken for another failure.
        if (over) throw over

        return value
    } catch (error) {
        // At the root, which is not run through the evaluator.
        if (error instanceof RangeError) refuse(RANGE)

        throw over ?? error
    } finally {
        left = Number.POSITIVE_INFINITY
        over = undefined
        weights = undefined
        patterns = undefined
    }
}
