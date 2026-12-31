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
// - `debugTypeDeep` is still the one thing that goes into a value to name its type, listing every key of a
//   map, and still a method of the evaluator that calls itself for what a list or a map holds;
// - it still does so for the values of the nodes that `markProgram` marks and no other
//   (cel-library.test.ts);
// - an operator or a function is still picked by the kind of a value and of what a list holds, no deeper;
// - the checker and the evaluator still make the type of a list or a map through the registry's getListType
//   and getMapType, also where they unify two types or fill in a `list<T>`;
// - a check still takes what it picks an operator or a function from off the registry, by operatorCandidates()
//   and functionCandidates(), and what those hand out still keeps what it picked in private fields only, so
//   that a new one with its public ones has picked nothing;
// - a checked tree still keeps types nowhere but in `checkedType`, `leftStaticType`, `rightStaticType`,
//   `argTypes` and the `iterCtx` of a loop, and what it picks from in `candidates`, and a run picks from
//   nowhere else (cel-library.test.ts);
// - the parser still asks the registry's findMacro about every call it reads;
// - the loop of a macro is still the `alternate` in the `meta` of its node, and still keeps its last item,
//   its last result and the context of the run in `iterCtx`;
// - for longer than a program it still keeps only the names of types, the choice of operator for each two of
//   them, and what it answers for each name it is asked for the macro of;
// - `==` and `in` still list the keys of both maps before they tell their number;
// - a parameter of type `ast` still registers a macro, with `typeCheck`, `evaluate` and `async`;
// - `1u` still evaluates to an object of the class every `uint` is of;
// - a regex, the one thing whose cost grows faster than what it reads, still only runs in Grant's functions.
// cel.ts relies on two things more: `argTypes` on a checked call, and `start` and `end` on a node.

import { said } from '@grantgate/words'
import { type ASTNode, type Environment, evaluate } from '@marcbachmann/cel-js'
import type { PatternCap } from './compile-cap.ts'
import { MAX_STRING } from './functions.ts'
import { ExpressionError, type Written } from './issues.ts'
import {
    isKept,
    keptShare,
    MAX_PATTERN,
    programSize,
    searchUnits,
    TOO_LARGE,
    writtenOut
} from './re2-library.ts'

interface Node {
    op: string
    args: unknown
}

/** A type as the library names it. */
interface Named {
    kind: string
    name: string
    /** What a list holds, or the values of a map. */
    valueType?: Named
    keyType?: Named
    /** The same type for a value of any type, which each type has of its own. */
    wrappedType: Named
}

/** What the library picks an operator or a function from. It keeps what it picked for each type, or two. */
interface Candidates {
    declarations: unknown[]
    returnType: unknown
    async: boolean
    macro: unknown
}

interface Registry {
    getType(name: string): Named
    getListType(item: Named): Named
    getMapType(key: Named, value: Named): Named
    operatorCandidates(op: string): Candidates
    functionCandidates(hasReceiver: boolean, name: string, args: number): Candidates
    findMacro(name: string, hasReceiver: boolean, args: number): unknown
}

interface Evaluator {
    registry: Registry
    run(node: object, context: unknown): unknown
    tryEval(node: object, context: unknown): unknown
    debugType(value: unknown): unknown
    debugTypeDeep(value: unknown): unknown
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
/** What the last evaluation took of its budget: what the limits are calibrated against. */
export let spent = 0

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
            throw new ExpressionError('EXP-120', said('EXP-120.has', { message: 'has() invalid argument' }))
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
                throw noKey(name)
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
/** How far into a value the library goes to name its type: what it holds is named by its kind. */
const NAMED_LEVELS = 1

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
/** The number of keys of each map it has named the type of, and what the first of them holds. */
let listed: WeakMap<object, [keys: number, first: unknown]> | undefined
/** What is looked for by `in`, under the node it is looked for in. */
let sought: WeakMap<object, unknown> | undefined

const noKey = (name: string) => {
    const message = `No such key: ${name}`

    return new ExpressionError('EXP-200', said('EXP-200.key', { params: { name }, message }))
}

/** `why` says what is wrong and what to do about it; `together`, that the unit of work is what is spent. */
function refuse(why: string, together?: true): never {
    over ??= Object.assign(new ExpressionError('EXP-203', NAMED.get(why) ?? exceeded(why)), { together })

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

const exceeded = (why: string) => `Cost budget exceeded: ${why}`
/** The reasons above as they are said. A unit of work's own reason has no words: no page shows it. */
const NAMED = new Map<string, Written>([
    [WORK, said('EXP-203.work', { message: exceeded(WORK) })],
    [SEARCH, said('EXP-203.search', { message: exceeded(SEARCH) })],
    [NESTED, said('EXP-203.nested', { params: { max: MAX_DEPTH }, message: exceeded(NESTED) })],
    [RANGE, said('EXP-203.range', { message: exceeded(RANGE) })],
    [LIST, said('EXP-203.list', { params: { max: MAX_ITEMS }, message: exceeded(LIST) })],
    [TEXT, said('EXP-203.text', { params: { max: MAX_STRING }, message: exceeded(TEXT) })],
    [BYTES, said('EXP-203.bytes', { params: { max: 4 * MAX_STRING }, message: exceeded(BYTES) })]
])

/**
 * What all the conditions of one unit of work may take together, in the units that each has a budget of its own
 * in. Whoever begins the work makes it, and hands it to what is asked in it.
 */
export interface WorkBudget {
    /** Units left. Below zero once something has been refused, as everything from then on is. */
    left: number
    /** The patterns whose compile it has been charged. */
    readonly compiled: Set<string>
    /** The shares of what is kept compiled that those come to (keptShare): past one, they do not all stay. */
    share: number
    /** Why what there is nothing left for is refused. */
    readonly why: string
}

/** What the unit of work of the running evaluation may still take, where it has a budget. */
let work: WorkBudget | undefined
/** What of that is left to the running evaluation. */
let workLeft = Number.POSITIVE_INFINITY

/** Runs `run`, which has to be synchronous, with what its evaluations take counted against `budget`. */
export function spending<Result>(budget: WorkBudget | undefined, run: () => Result): Result {
    const before = work
    work = budget

    try {
        return run()
    } finally {
        work = before
    }
}

/**
 * Takes `units` from what the running evaluation may do, and `together` from what its unit of work may, and
 * refuses it once they are not there. What the evaluation has no budget for is not done, so its unit of work
 * is not charged for it.
 */
export function charge(units: number, why = WORK, together = units): void {
    left -= units

    if (!(left >= 0)) refuse(why)

    workLeft -= together

    // Without a unit of work there is no end to what is left of it.
    if (!(workLeft >= 0)) refuse((work as WorkBudget).why, true)
}

/**
 * Compiling a pattern, which an evaluation is charged for as it comes to it, and its unit of work once, as it
 * stays compiled from then on: whether or not it was compiled already, so that the count is the same either way.
 * Past what can all stay, the work is charged each time too.
 */
function chargeCompile(pattern: string, units: number): void {
    const paid = work?.compiled.has(pattern) && work.share <= 1

    charge(units, SEARCH, paid ? 0 : units)

    if (work && !work.compiled.has(pattern)) {
        work.compiled.add(pattern)
        work.share += keptShare(pattern)
    }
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
/** A range that ends past ASCII, as its character or as \x{…}, which can take in over 100,000 characters. */
const WIDE_RANGE = /-(?:\P{ASCII}|\\x\{)/gu

/** Compiling a regex takes time for each of its characters, and more for each of a long one. */
const compilingRegex = (pattern: string) => {
    // A longer one is refused before it is compiled (re2-library.ts).
    const length = Math.min(pattern.length, MAX_PATTERN)
    const long = 600 * Math.max(0, length - 256)

    if (!FOLDING.test(pattern)) return 1000 * length + long

    // Folding case, RE2 takes up to 2 ms to go through a wide range, and reads a pattern up to three times, as
    // one that starts with `^` or that it refuses; what the characters are charged for covers one.
    return 8000 * length + long + 40_000 * (pattern.slice(0, MAX_PATTERN).match(WIDE_RANGE)?.length ?? 0)
}

/**
 * A repetition writes out what it repeats, up to 400 bytes an instruction, more than the characters tell. Past
 * 1000 instructions it is charged by that memory: one evaluation writes out some 400,000.
 */
const expanding = (pattern: string) => 25 * Math.max(0, writtenOut(pattern) - 1000)

/** A glob has no counted repetition and folds no case: its regex compiles in about 1 µs a character. */
export const compilingGlob = (pattern: string) => 100 + 10 * pattern.length

/**
 * A cap of `units` for the regexes of one check. Each costs what compiling it is charged at here, or its share
 * of the units by what it takes of the patterns kept, whichever is more: so those of a document under the cap
 * are all kept compiled, and not compiled again each time that they are asked for.
 */
export const newPatternCap = (units: number): PatternCap => ({
    price: (pattern, glob) =>
        Math.max(
            glob ? compilingGlob(pattern) : compilingRegex(pattern) + expanding(pattern),
            Math.ceil(units * keptShare(pattern))
        ),
    left: units,
    paid: new Map(),
    refused: 0
})

/** What `compile` gives of a regex that a condition reads, which has one more way out of a size refusal. */
export function inCondition<Result>(compile: () => Result): Result {
    try {
        return compile()
    } catch (error) {
        const refusal = error as ExpressionError
        if (refusal.message === TOO_LARGE) {
            const { message, words } = said('EXP-130.too_large_condition', {
                message: `${TOO_LARGE}, or check the length with size()`
            })
            refusal.message = message
            refusal.words = words
        }

        throw error
    }
}

/**
 * A search by RE2 takes up to the size of the pattern for each character, and is charged for that ahead of it,
 * whatever it turns out to take. Compiling is charged ahead too, before it is known that the pattern compiles.
 */
export function chargeSearch(pattern: string, characters: number, compiling?: number): void {
    // Once to an evaluation, and again each time that it has been dropped and has to be compiled.
    if (!patterns?.has(pattern) || !isKept(pattern)) {
        chargeCompile(pattern, (compiling ?? compilingRegex(pattern)) + expanding(pattern))
    }

    const size = inCondition(() => programSize(pattern))

    patterns ??= new Set()
    patterns.add(pattern)
    // RE2 takes up to about 10 ns for each instruction at each character, whichever way it matches.
    charge(searchUnits(size, characters), SEARCH)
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
    /** The left side of `in`: read as whole, and compared with each item of a list. */
    | 'sought'
    /** The right side of `in`: a list is read item by item, and of a map one key is looked up. */
    | 'searched'
    /** `size()`: the characters of a text are counted, and the keys of a map listed. */
    | 'size'
    /** Every character of it is read into something: `json()`. */
    | 'text'
    /** Ranged over: the keys of a map are listed first. */
    | 'keys'

const uses = new WeakMap<object, Use>()
/** The nodes whose value an operator or a call names the type of, to pick what it does or to say it cannot. */
const typed = new WeakSet<object>()
/** What `in` looks in, under the node of what it looks for. */
const ranges = new WeakMap<object, object>()

/** Exported for its test, which holds the marked nodes to what the library names. */
export const isNamed = (node: object) => typed.has(node)

const keyCount = (value: unknown) => (isPlain(value) ? Object.keys(value).length : 0)

function spend(use: Use, value: unknown): void {
    if (use === 'key') {
        checkKey(value)
    } else if (use === 'all' || use === 'sought' || (use === 'searched' && Array.isArray(value))) {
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
 * What the library goes through to name the type of a value (`debugTypeDeep`), to the levels it is given: the
 * first item of each list, and for a map all its keys, to take the first. It does so again every time.
 */
function typing(value: unknown): number {
    let units = 0

    for (let level = 0; level < NAMED_LEVELS && typeof value === 'object' && value !== null; level += 1) {
        if (Array.isArray(value)) {
            value = value[0]
        } else if (value instanceof Map) {
            value = value.values().next().value
        } else if (isPlain(value)) {
            listed ??= new WeakMap()

            let map = listed.get(value)

            if (!map) {
                const keys = Object.keys(value)
                map = [keys.length, Object.getOwnPropertyDescriptor(value, keys[0] ?? '')?.value]
                listed.set(value, map)
            }

            units += map[0]
            value = map[1]
        } else {
            break
        }

        units += 1
    }

    return units
}

/** The keys of the maps in `value`, which `weight` has been through and found not too deep. */
function keysWithin(value: unknown): number {
    const within = (sum: number, item: unknown) => sum + keysWithin(item)

    if (Array.isArray(value)) return value.reduce<number>(within, 0)
    if (!isPlain(value)) return 0

    const held = Object.values(value)

    return held.reduce<number>(within, held.length)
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

/** A macro's loop, as it stands on the tree of a program. */
interface Loop {
    iterCtx: { reuse(parent: unknown): unknown; iterValue: unknown; accuValue: unknown }
}

/** The loops of the macros of each program, under its root. */
const loops = new WeakMap<object, Loop[]>()

/**
 * Lets go of what the loops of a run keep on the tree of its program, which is kept to be run again: the item
 * and the result they came to last, and by way of their context everything that the run was given.
 */
function forget(root: object): void {
    for (const { iterCtx } of loops.get(root) ?? []) {
        iterCtx.reuse(undefined)
        iterCtx.iterValue = undefined
        iterCtx.accuValue = undefined
    }
}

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
        throw noKey('__proto__')
    }

    // A `uint` is the one number the library holds as an object.
    const uint = typeof key === 'object' && key !== null && Object.getPrototypeOf(key) === UINT

    if (!uint && !['string', 'number', 'bigint', 'boolean'].includes(typeof key)) {
        const message = 'A key is text, a number or a bool'

        throw new ExpressionError('EXP-121', said('EXP-121.key', { message }))
    }
}

/** The evaluator of `env`, as it hands itself to a function it calls. */
function evaluatorOf(env: Environment): Evaluator {
    captured = undefined
    env.parse(`${CAPTURE}()`)({})

    const evaluator = captured as Evaluator | undefined

    if (!evaluator) {
        throw new Error('The CEL library no longer hands its evaluator to a function it calls')
    }

    return evaluator
}

/**
 * The parser asks for a macro of every call it reads, and the registry keeps what it found under each name it
 * is asked about, for as long as the process lives. It is not asked about a name that nothing is registered
 * under.
 */
export function keepKnownNames(env: Environment): Environment {
    const { registry } = evaluatorOf(env)
    const known = new Set(env.getDefinitions().functions.map(({ name }) => name))
    const { findMacro } = registry
    let asked = false

    registry.findMacro = function (this: Registry, name, hasReceiver, args) {
        asked = true

        return known.has(name) ? findMacro.call(this, name, hasReceiver, args) : undefined
    }

    env.parse('grant_probe()')

    if (!asked) {
        throw new Error('The CEL library no longer asks its registry for the macro of a call')
    }

    return env
}

// ── What is kept of a type ─────────────────────────────────────────────────────────────────────────
// The library keeps every type it names, and its choice of operator for each two of them, for as long as the
// process lives, so what is nested in ever new ways fills the memory. A check has to have every type in full:
// it gets types of its own, and picks from candidates of its own. Everywhere else a list or a map holds its
// contents by their kind alone, which leaves some hundreds of names and picks the same operator or function.
// That goes for the program that was checked too: once it has been, what is shared stands on its tree in place
// of what was made to check it, so that neither it nor its runs keep anything of their own.

/**
 * How many characters the names of the types of one check may come to. A list nested as deep as the parser
 * takes needs three quarters of it; types that double at every step pass it.
 */
const MAX_TYPE_NAMES = 4 * MAX_STRING

/** What the running check has made, under the two things that each was made for. */
let checking: Map<unknown, Map<unknown, unknown>> | undefined
/** The same, each with the shared one that stands in its place once the check is over. */
const lent = new Map<unknown, unknown>()
/** What is left of that for the running check. Each time it takes candidates of its own counts one too. */
let room = MAX_TYPE_NAMES

/** What the running check made for `of` and `from`: made now, where this is the first time. */
function once<Made>(of: unknown, from: unknown, make: () => Made): Made {
    const under = checking?.get(of) ?? new Map<unknown, unknown>()
    const made = (under.get(from) as Made | undefined) ?? make()

    checking?.set(of, under.set(from, made))

    return made
}

/** Has `registry` keep no type that a check names. */
function keepNoTypes(registry: Registry): void {
    // Looked up when asked, so that what stands there then is what answers.
    const library = Object.getPrototypeOf(registry) as Registry
    const Type = registry.getType('list').constructor as new (parts: object) => Named
    // With its contents named by their kind: itself, where it holds nothing or is so named already.
    const byKind = (type: Named) => (type.valueType ? registry.getType(type.kind) : type)
    // Whether a running check needs a type of its own for what holds this one.
    const deep = (type: Named) => checking && byKind(type) !== type
    const named = (kept: Named, name: string, valueType: Named, keyType?: Named) => {
        room -= name.length

        if (room < 0) {
            // Such a one was taken once, at what it cost.
            const message = 'The types in this expression are too long to check; nest fewer lists and maps'
            const error = new ExpressionError('EXP-141', said('EXP-141.types', { message }))

            throw Object.assign(error, { wasAllowed: true as const })
        }

        const made = new Type({ kind: kept.kind, type: kept.kind, name, valueType, keyType })
        lent.set(made, kept).set(made.wrappedType, kept.wrappedType)

        return made
    }

    // One type for each thing it holds, as the library has it: it tells types apart by which object they are.
    registry.getListType = (item) => {
        const kept = library.getListType.call(registry, byKind(item))

        return deep(item) ? once('list', item, () => named(kept, `list<${item.name}>`, item)) : kept
    }

    registry.getMapType = (...of) => {
        // To write out a type with a placeholder the library asks by name, as for 'dyn'.
        const [key, value] = of.map((each) =>
            typeof each === 'string' ? registry.getType(each) : each
        ) as typeof of
        const kept = library.getMapType.call(registry, byKind(key), byKind(value))

        return deep(key) || deep(value)
            ? once(key, value, () => named(kept, `map<${key.name}, ${value.name}>`, value, key))
            : kept
    }

    // The library's own candidates, but for what they have picked, which is private and so not copied. The
    // types they build to match a template go by this registry too: the shared ones name the one they came by.
    const own = (shared: Candidates) => {
        if (!checking) return shared

        room -= 1
        const Own = shared.constructor as new (registry: Registry) => Candidates

        return once('pick', shared, () => {
            const mine = Object.assign(new Own(registry), shared, { registry })
            lent.set(mine, shared)

            return mine
        })
    }

    registry.operatorCandidates = (...of) => own(library.operatorCandidates.apply(registry, of))
    registry.functionCandidates = (...of) => own(library.functionCandidates.apply(registry, of))
}

/** A node of a checked tree, with what the checker left on it. */
interface Checked extends Node {
    candidates?: unknown
    checkedType?: unknown
    leftStaticType?: unknown
    rightStaticType?: unknown
    argTypes?: unknown[]
    meta?: { alternate?: Checked }
}

interface Comprehension {
    iterable: unknown
    init: unknown
    step: unknown
    iterCtx?: { iterType?: unknown; accuType?: unknown }
}

/** Has `holder` hold under `at` what everything shares, where it holds what the check made. */
function restore<Holder>(holder: Holder, at: keyof Holder): void {
    const shared = lent.get(holder[at])

    if (shared) holder[at] = shared as Holder[keyof Holder]
}

/** Puts on the tree of a checked program what everything shares, in place of what its check made. */
function release(node: unknown): void {
    if (Array.isArray(node)) {
        for (const each of node) release(each)
        return
    }

    if (!isNode(node)) return

    const held = node as Checked

    restore(held, 'candidates')
    restore(held, 'checkedType')
    restore(held, 'leftStaticType')
    restore(held, 'rightStaticType')

    const { argTypes } = held

    if (argTypes) for (const at of argTypes.keys()) restore(argTypes, at)

    // What a macro stands for is what was checked, and holds its parts: going through both would double the
    // way at every macro in a chain.
    if (held.meta?.alternate) {
        release(held.meta.alternate)
    } else if (held.op === 'comprehension') {
        const { iterable, init, step, iterCtx } = held.args as Comprehension

        for (const part of [iterable, init, step]) release(part)

        if (iterCtx) {
            restore(iterCtx, 'iterType')
            restore(iterCtx, 'accuType')
        }
    } else {
        release(held.args)
    }
}

/**
 * Type-checks a program of a guarded environment with every type in full, as the library has it, and leaves
 * nothing that was made to do so on the program or anywhere else.
 */
export function checkProgram<Result>(program: { ast?: ASTNode; check(): Result }): Result {
    checking = new Map()
    room = MAX_TYPE_NAMES

    try {
        return program.check()
    } finally {
        try {
            release(program.ast)
        } finally {
            // Also when that could not be done, as where the stack has run out.
            lent.clear()
            checking = undefined
        }
    }
}

/** How many times a type has been asked for by way of Grant, in this process. */
let naming = 0

/**
 * The library goes as far into a value as it goes to name its type, every time. Past what a run keeps of a
 * name, it is given the kind alone.
 */
function nameFewLevels(evaluator: Evaluator): void {
    const { debugTypeDeep } = evaluator
    let level = 0

    evaluator.debugTypeDeep = function (this: Evaluator, value) {
        naming += 1

        if (level === NAMED_LEVELS) return this.debugType(value)

        level += 1

        try {
            return debugTypeDeep.call(this, value)
        } finally {
            level -= 1
        }
    }
}

/**
 * Has the evaluator of `env` pass every node it runs by Grant, which counts what it does, holds what it makes
 * to a length and refuses a computed key that is none: what stands between `[` and `]` is compiled as written,
 * so that its type is still checked.
 */
export function guard(env: Environment): Evaluator {
    const evaluator = evaluatorOf(env)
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

        // Only a list or a map is gone through to name its type.
        if (typeof value === 'object' && typed.has(node)) charge(typing(value))

        if (use === 'sought') {
            sought ??= new WeakMap()
            sought.set(ranges.get(node) as object, value)
        }

        // Each item is compared with what is looked for, which lists the keys of both maps every time.
        if (use === 'searched' && Array.isArray(value)) charge(keysWithin(sought?.get(node)) * value.length)

        return value
    }

    evaluator.tryEval = function (this: Evaluator, node, context) {
        const result = tryEval.call(this, node, context)

        // No `||` and no `exists()` goes on past a limit.
        if (over) throw over

        return result
    }

    keepNoTypes(evaluator.registry)
    nameFewLevels(evaluator)

    // An operator asks for the name of a value's type one way, and a call another: both are tried.
    const before = naming
    env.parse('dyn(dyn(1)) == 1')({})

    if (naming - before < 2) {
        throw new Error('The CEL library no longer names the type of a value through `debugTypeDeep`')
    }

    // A check of this makes a list type and a map type, named in 15 and 22 characters, and asks four times for
    // what to pick from: a hook that the library passes by shows in what is left.
    checkProgram(env.parse('size([[1]]) + size({"a": [1]}) == 3'))

    if (room > MAX_TYPE_NAMES - 41) {
        throw new Error('The CEL library no longer asks its registry for the types and candidates of a check')
    }

    return evaluator
}

/** The operators that read what is on both sides of them, or on their one side. */
const OPERATORS = new Set(['!=', '==', 'in', '+', '-', '*', '/', '%', '<', '<=', '>', '>=', '!_', '-_'])
/** The macros that range over their receiver, when their first argument is the name of each item. */
const RANGING = new Set(['all', 'exists', 'exists_one', 'filter', 'map'])
/** The calls that give their argument back, or read none of it. */
const PASSING = new Set(['dyn', 'grant_has'])

/** Marks on a checked program what each node does with the values under it, and finds its loops. */
export function markProgram(root: ASTNode): void {
    const found: Loop[] = []

    markUnder(root, found)
    loops.set(root, found)
}

function markUnder(node: unknown, found: Loop[]): void {
    if (Array.isArray(node)) {
        for (const each of node) markUnder(each, found)
        return
    }

    if (!isNode(node)) return

    const { op, args } = node
    const loop = (node as { meta?: { alternate?: { args?: Partial<Loop> } } }).meta?.alternate?.args

    if (loop?.iterCtx) found.push(loop as Loop)

    const use = (child: unknown, as: Use) => {
        if (isNode(child)) uses.set(child, as)
    }

    // The library names what an operator or a call is given, to pick what to do with it, and what a `?:`,
    // `||` or `&&` is given in place of a bool, to say so.
    const mark = (child: unknown) => {
        if (isNode(child)) typed.add(child)
    }

    if (op === '?:') mark((args as Node[])[0])
    if (op === '||' || op === '&&' || OPERATORS.has(op)) for (const child of [args].flat()) mark(child)

    if (op === '[]') {
        use((args as Node[])[1], 'key')
    } else if (op === 'call') {
        const [name, given] = args as [string, Node[]]

        given.forEach(mark)
        if (!PASSING.has(name)) for (const child of given) use(child, name === 'size' ? 'size' : 'all')
    } else if (op === 'rcall') {
        const [name, receiver, given] = args as [string, Node, Node[]]

        if (name === 'json') parsers.add(node)

        if (RANGING.has(name) && given[0]?.op === 'id') {
            // A macro names nothing itself. It puts its predicate, which `map` alone may go without, into a
            // `?:`, `||` or `&&`.
            if (name !== 'map' || given.length === 3) mark(given[1])
            use(receiver, 'keys')
        } else {
            for (const child of [receiver, ...given]) mark(child)
            use(receiver, name === 'size' ? 'size' : name === 'json' ? 'text' : 'all')
            for (const child of given) use(child, 'all')
        }
    } else if (OPERATORS.has(op)) {
        for (const child of [args].flat()) use(child, 'all')

        if (op === 'in') {
            const [left, right] = args as [Node, Node]
            use(left, 'sought')
            use(right, 'searched')
            ranges.set(left, right)
        }
    }

    markUnder(args, found)
}

/**
 * Runs a checked program of a guarded environment under the budget, and refuses the answer should the guard
 * have seen none of it: what is not watched has no limits. The root alone is not run through the evaluator.
 */
export function guarded<T>(root: ASTNode, evaluate: () => T): T {
    const before = seen
    left = BUDGET
    workLeft = work?.left ?? Number.POSITIVE_INFINITY

    try {
        // Spent, so nothing more of this unit of work is judged, whatever it would take.
        if (workLeft < 0) refuse((work as WorkBudget).why, true)

        const value = evaluate()
        const unseen = seen === before && [(root as Node).args].flat(2).some(isNode)

        if (unseen || value instanceof Promise) {
            const message =
                'The expression could not be held to its limits, so it is refused; write it more simply'

            throw new ExpressionError('EXP-203', said('EXP-203.held', { message }))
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
        spent = BUDGET - left
        left = Number.POSITIVE_INFINITY

        if (work) work.left = workLeft

        workLeft = Number.POSITIVE_INFINITY
        over = undefined
        weights = undefined
        patterns = undefined
        listed = undefined
        sought = undefined
        forget(root)
    }
}
