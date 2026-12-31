// SPDX-License-Identifier: Apache-2.0
// CEL conditions for rules, visibility, input defaults and routing (.plan/07 §3–§8), on
// @marcbachmann/cel-js behind this wrapper (D-04). The wrapper enforces what the library does not:
//
// - the subset: no cel.bind, type(), reserved names or optional syntax, comprehensions nested ≤ 2, and no
//   call that is not listed (calls.ts);
// - per-context namespaces, so rules can never read actor, inputs or run (D-07.3);
// - RE2 for every regex: the library's matches() uses the backtracking JS engine (ReDoS), so calls to
//   matches() and pathsChanged() are renamed to RE2-backed functions before compiling, and so are the calls
//   the library answers more loosely than CEL does (strict.ts);
// - no reading of what a value inherits: has() and the computed keys of `[]` (cel-library.ts);
// - two bounds on what an evaluation costs. A program is accepted only if its worst case fits a static bound,
//   over the largest lists Grant ever passes in (LIMITS.cost below). That counts what is written, not how long
//   a text is or what is built on the way, so every evaluation also has a budget that is counted as it runs
//   (cel-library.ts). The guard there sees each node and what it makes, not what happens inside a function:
//   a function registered without charge() for more than its arguments weigh is an uncharged path, and
//   costs.test.ts lists every one there is.

import { said, type Words } from '@grantgate/words'
import { type ASTNode, Environment } from '@marcbachmann/cel-js'
import { REFUSED, refusedCall } from './calls.ts'
import {
    charge,
    chargeSearch,
    chargeSearching,
    checkProgram,
    compilingGlob,
    guard,
    guarded,
    inCondition,
    keepKnownNames,
    markProgram,
    registerInternals,
    spending,
    type WorkBudget
} from './cel-library.ts'
import { type Asked, affords, noting, OverCap, unjudgedInRun } from './compile-cap.ts'
import { allows, CONTEXTS, type ContextId, isNamespace } from './contexts.ts'
import {
    globToRe2,
    joinStrings,
    MAX_STRING,
    re2FullMatch,
    re2Matches,
    replaceAll,
    semver,
    semverCompare,
    semverSatisfies,
    timeOfDay,
    withinLargest
} from './functions.ts'
import { ExpressionError, type Issue, issue, type Written } from './issues.ts'
import { libraryWords } from './library-words.ts'
import { checkPattern, MAX_PATTERN } from './re2-library.ts'
import { CONVERSIONS, LITERALS, ownMethod, registerStrict, STRICT_NAMES } from './strict.ts'

export const LIMITS = {
    sourceChars: 2000,
    astNodes: 500,
    comprehensionDepth: 2,
    cost: 10_000,
    softMs: 5
} as const

/** The newest changes that a condition, a template or a card reads (07 §4.1). */
export const MAX_FACT_CHANGES = 250

/** Largest list Grant ever puts in each path; any other list counts as 100 (.plan/07 §7). */
const LIST_BOUNDS = new Map([
    ['release.changes', MAX_FACT_CHANGES],
    ['release.authors', 100],
    ['release.changedPaths', 1000],
    ['actor.roles', 20]
])
const DEFAULT_LIST_BOUND = 100
/** The longest list known under each name, for one that is reached through a variable. */
const FIELD_BOUNDS = new Map(
    [...LIST_BOUNDS].map(([path, bound]) => [path.slice(path.indexOf('.') + 1), bound])
)
/** Lists at other paths are costed at DEFAULT_LIST_BOUND but may hold up to this many (.plan/07 §7.2). */
const MAX_LIST = 1000
const COMPREHENSIONS = new Set(['all', 'exists', 'exists_one', 'filter', 'map'])
const BOOLEAN_CONTEXTS: readonly ContextId[] = [
    'rule.when',
    'action.visibleWhen',
    'input.visibleWhen',
    'routing.when'
]
const RESERVED_PREFIX = 'grant_'
/** The release as pathsChanged() reads it: under a name that no expression can bind to something else. */
const CHANGES_OF = 'grant_release'
/** The one name under which a prototype object is handed out; every other holds a function, which is refused. */
const PROTOTYPE = '__proto__'
/** Room for what renaming adds, so that LIMITS are on what was written. */
const COMPILED_LIMITS = { maxAstNodes: LIMITS.astNodes * 3, maxDepth: 500 }

const ONE_GLOB = said('EXP-121.glob', { message: '`pathsChanged()` takes one glob, as a string' })
const NO_PATHS = said('EXP-121.paths', { message: '`release.changedPaths` is not a list' })
/** Which argument of these calls is text. */
const TEXT_ARGUMENT = new Map([
    ['matches', 1],
    ['join', 1],
    ['pathsChanged', 0]
])

/** The methods that Grant runs itself, and what they are compiled as (D-07.19). */
const METHODS = new Map([
    ['matches', 'grant_re2_matches'],
    ['join', 'grant_join']
])

/** What a user wrote, by what it is compiled as: for the messages about what was compiled. */
const WRITTEN = new Map<string, string>([
    ...[...METHODS].map(([name, own]): [string, string] => [own, name]),
    ...STRICT_NAMES.map((name): [string, string] => [`${RESERVED_PREFIX}${name}`, name]),
    ['grant_paths_changed', 'pathsChanged'],
    ['grant_has', 'has'],
    [CHANGES_OF, 'release']
])
const COMPILED_NAMES = new RegExp(`\\b(?:${[...WRITTEN.keys()].join('|')})\\b`, 'g')
/** The methods that take nothing but text, by what they are compiled as. */
const TEXT_METHODS = new Map([...METHODS].map(([name, own]) => [own, name]))

/** Has `compile` compile the pattern of `glob`: the error of one that cannot be names the glob. */
function compiledGlob(glob: string, pattern: string, compile: () => unknown): void {
    if (pattern.length > MAX_PATTERN) {
        const limit = `the pattern it makes may be at most ${MAX_PATTERN} characters`

        const message = `\`${glob}\` is too long a glob: ${limit}; write a shorter one`
        // The saying leaves the glob out: such a message is always cut in the middle of it.
        throw new ExpressionError('EXP-403', said('EXP-403.long', { params: { max: MAX_PATTERN }, message }))
    }

    try {
        compile()
    } catch (error) {
        if ((error as ExpressionError).code !== 'EXP-130') throw error

        const message = `\`${glob}\` is not a valid glob`

        throw new ExpressionError('EXP-403', said('EXP-403.glob', { params: { glob }, message }))
    }
}

/**
 * Whether a text matches `glob`. What does not start and end as the glob does is told without RE2, and is not
 * charged as a search.
 */
function globSearch(glob: string): (value: string) => boolean {
    // Written out again for each call.
    charge(glob.length)

    const pattern = globToRe2(glob)
    const search = (characters: number) =>
        compiledGlob(glob, pattern, () => chargeSearch(pattern, characters, compilingGlob(pattern)))

    // Only what stands between brackets can make a pattern that RE2 refuses, and one that does fails whatever
    // it is asked about. Any other is compiled for the first text that it may match.
    if (glob.includes('[') && pattern.length <= MAX_PATTERN) search(0)

    const head = glob.slice(0, /[*?[]/.exec(glob)?.index ?? glob.length)
    const last = Math.max(glob.lastIndexOf('*'), glob.lastIndexOf('?'), glob.lastIndexOf(']'))
    let tail = glob.slice(last + 1)

    // The slash after `**` may stand for nothing.
    if (glob[last - 1] === '*' && tail.startsWith('/')) tail = tail.slice(1)

    return (value) => {
        if (!value.startsWith(head) || !value.endsWith(tail)) return false

        search(value.length)

        return re2FullMatch(value, pattern)
    }
}

const base = registerStrict(registerInternals(new Environment({ limits: { maxAstNodes: LIMITS.astNodes } })))
    .registerFunction('string.grant_re2_matches(string): bool', (value: string, pattern: string) => {
        chargeSearch(pattern, value.length)

        return re2Matches(value, pattern)
    })
    // Given the list alone: of a map, the library works out the type from what it holds first.
    .registerFunction('grant_paths_changed(dyn, string): bool', (paths: unknown, glob: string) => {
        if (!Array.isArray(paths)) {
            throw new ExpressionError('EXP-121', NO_PATHS)
        }

        const texts = paths.filter((path) => typeof path === 'string')

        // Path by path, and no further than the first that matches. With none, the glob is not read.
        return texts.length > 0 && texts.some(globSearch(glob))
    })
    .registerFunction('string.replace(string, string): string', (value: string, from: string, to: string) => {
        chargeSearching(value, from)
        // The text is taken apart and put together again.
        charge(value.length)

        return replaceAll(value, from, to)
    })
    .registerFunction('list.grant_join(): string', (list: unknown[]) => joinStrings(list))
    .registerFunction('list.grant_join(string): string', joinStrings)
    .registerFunction('string.glob(string): bool', (value: string, glob: string) => globSearch(glob)(value))
    .registerFunction('semver(string): map', (value: string) => new Map(Object.entries(semver(value))))
    .registerFunction('semverCompare(string, string): int', semverCompare)
    .registerFunction('semverSatisfies(string, string): bool', (value: string, range: string) => {
        charge(range.length * 16)

        return semverSatisfies(value, range)
    })
    .registerFunction('timeOfDay(google.protobuf.Timestamp, string): string', (at: Date, zone: string) => {
        // A formatter is made for each call.
        charge(4000)

        return timeOfDay(at, zone)
    })

// What is parsed here is as a user wrote it, before anything is refused.
keepKnownNames(base)

const environments = new Map<ContextId, Environment>()

function environmentFor(context: ContextId): Environment {
    let env = environments.get(context)

    if (!env) {
        env = base.clone({ limits: COMPILED_LIMITS })

        for (const namespace of CONTEXTS[context]) {
            if (namespace !== 'secrets') {
                env.registerVariable(namespace, namespace === 'now' ? 'google.protobuf.Timestamp' : 'dyn')
            }
        }

        if (allows(context, 'release')) {
            env.registerVariable(CHANGES_OF, 'dyn')
        }

        guard(env)
        environments.set(context, env)
    }

    return env
}

/** The expression as written, before anything is renamed; throws on what does not parse. */
export const parseCel = (source: string): ASTNode => base.parse(source).ast

/** Every variable and function an expression of `context` can use. */
export const celDefinitions = (context: ContextId) => environmentFor(context).getDefinitions()

export interface CompiledProgram {
    readonly source: string
    readonly context: ContextId
    /** Worst-case cost, already checked against LIMITS.cost. */
    readonly cost: number
    readonly evaluate: (activation: Record<string, unknown>) => unknown
}

type Node = ASTNode & { op: string; args: unknown }

const isNode = (value: unknown): value is Node =>
    typeof value === 'object' && value !== null && 'op' in value && 'args' in value

const range = (node: Node) => ({ start: node.start, end: node.end })

/** `release.changes` for a member chain rooted at an identifier, otherwise undefined. */
function pathOf(node: Node): string | undefined {
    if (node.op === 'id') {
        return node.args as string
    }

    if (node.op === '.') {
        const [object, field] = node.args as [Node, string]
        const parent = pathOf(object)

        return parent === undefined ? undefined : `${parent}.${field}`
    }

    return undefined
}

interface Walk {
    context: ContextId
    bound: Set<string>
    depth: number
    /** Count the cost as it was counted when expressions published by then were taken. */
    asBefore?: boolean
}

/** The most items a comprehension over `receiver` can go through. */
function listBound(receiver: Node, walk: Walk): number {
    if (receiver.op === 'list' || receiver.op === 'map') {
        return (receiver.args as unknown[]).length
    }

    const path = pathOf(receiver)

    // By the path's name whoever it belongs to, and a name every object has as no number at all.
    if (walk.asBefore) {
        return path !== undefined && path in {}
            ? Number.NaN
            : (LIST_BOUNDS.get(path ?? '') ?? DEFAULT_LIST_BOUND)
    }

    if (path === undefined) return DEFAULT_LIST_BOUND

    const names = path.split('.')

    if (!walk.bound.has(names[0] as string)) return LIST_BOUNDS.get(path) ?? DEFAULT_LIST_BOUND

    // A variable may hold a namespace, under its own name or another: the list may be any known under the
    // last name of the path, or none of them.
    const known = names.length > 1 ? FIELD_BOUNDS.get(names.at(-1) as string) : undefined

    return Math.max(DEFAULT_LIST_BOUND, known ?? 0)
}

/** A refusal of what was taken once, as published conditions may hold it. */
const nowRefused = (name: string, node: Node) =>
    Object.assign(notAllowed(name), { node, wasAllowed: true as const })

const notAllowed = (name: string) => {
    const message = `\`${name}\` is not allowed`

    return new ExpressionError('EXP-130', said('EXP-130.refused', { params: { name }, message }))
}

/** Checks the subset and namespaces, and returns the worst-case cost of the node. */
function inspect(node: Node, walk: Walk): number {
    const children = (value: unknown): number => {
        if (isNode(value)) {
            return inspect(value, walk)
        }

        return Array.isArray(value) ? value.reduce<number>((sum, item) => sum + children(item), 0) : 0
    }

    switch (node.op) {
        case 'value':
            return 1
        case 'id': {
            const name = node.args as string

            if (walk.bound.has(name)) {
                return 1
            }

            if (name === 'cel' || name.startsWith(RESERVED_PREFIX)) {
                throw Object.assign(notAllowed(name), { node })
            }

            if (!isNamespace(name)) {
                const message = `Unknown identifier \`${name}\``

                throw Object.assign(
                    new ExpressionError('EXP-110', said('EXP-110', { params: { name }, message })),
                    {
                        node
                    }
                )
            }

            if (!allows(walk.context, name) || name === 'secrets') {
                const message = `\`${name}\` is not available here`
                const written = said('EXP-111.name', { params: { name }, message })

                throw Object.assign(new ExpressionError('EXP-111', written), { node })
            }

            return 1
        }
        case '.':
        case '[]': {
            const [, key] = node.args as [Node, Node | string]

            if ((typeof key === 'string' ? key : literal(key)) === PROTOTYPE) {
                throw nowRefused(PROTOTYPE, node)
            }

            return 1 + children(node.args)
        }
        case '.?':
        case '[?]':
            // Not reached while the library parses no optional syntax: it has no words.
            throw Object.assign(
                new ExpressionError('EXP-130', 'Optional syntax is not allowed; use has() and null'),
                { node }
            )
        case 'call': {
            const [name, args] = node.args as [string, Node[]]

            if (name.startsWith(RESERVED_PREFIX)) {
                throw Object.assign(notAllowed(`${name}()`), { node })
            }

            const refused = refusedCall(name, 'function')

            if (refused) {
                throw Object.assign(refused, { node })
            }

            checkLiteralArguments(name, args)

            if (name === 'pathsChanged') {
                if (args.length !== 1) {
                    throw Object.assign(new ExpressionError('EXP-121', ONE_GLOB), { node })
                }

                if (!allows(walk.context, 'release')) {
                    const message = '`pathsChanged()` reads the release, which is not available here'
                    const written = said('EXP-111.paths_changed', { message })

                    throw Object.assign(new ExpressionError('EXP-111', written), { node })
                }

                // One glob match per changed path.
                return 2 + (LIST_BOUNDS.get('release.changedPaths') ?? MAX_LIST) + children(args)
            }

            return 2 + children(args)
        }
        case 'rcall': {
            const [name, receiver, args] = node.args as [string, Node, Node[]]

            // No method of `grant_` was ever taken.
            if (name.startsWith(RESERVED_PREFIX)) {
                throw Object.assign(notAllowed(`.${name}()`), { node })
            }

            const refused = refusedCall(name, 'method')

            if (refused) {
                // A name nobody has is told after what it is called on. One refused on purpose may bind a name
                // of its own, which the walk of its arguments would take for unknown.
                if (!REFUSED.method.has(name)) inspect(receiver, walk)

                // Those refused on purpose were taken once, but for `cel.bind()`, as `cel` is no name unless
                // a variable is called so.
                const bare = receiver.op === 'id' && receiver.args === 'cel' && !walk.bound.has('cel')
                const taken = REFUSED.method.has(name) && !(name === 'bind' && bare)

                throw Object.assign(refused, { node }, taken && { wasAllowed: true as const })
            }

            if (COMPREHENSIONS.has(name) && isNode(args[0]) && args[0].op === 'id') {
                if (walk.depth >= LIMITS.comprehensionDepth) {
                    const max = LIMITS.comprehensionDepth
                    const message = `Comprehensions nested deeper than ${max} are not allowed`
                    const written = said('EXP-130.nested', { params: { max }, message })

                    throw Object.assign(new ExpressionError('EXP-130', written), { node })
                }

                const variable = args[0].args as string

                if (variable.startsWith(RESERVED_PREFIX)) {
                    throw nowRefused(variable, node)
                }

                const iterations = listBound(receiver, walk)
                const inner: Walk = {
                    ...walk,
                    bound: new Set([...walk.bound, variable]),
                    depth: walk.depth + 1
                }
                const body = args
                    .slice(1)
                    .reduce((sum, arg) => sum + (isNode(arg) ? inspect(arg, inner) : 0), 0)

                return inspect(receiver, walk) + iterations * (body + 1)
            }

            checkLiteralArguments(name, [receiver, ...args])

            return 2 + inspect(receiver, walk) + children(args)
        }
        default:
            return 1 + children(node.args)
    }
}

const literal = (node: Node | undefined) =>
    node?.op === 'value' && typeof node.args === 'string' ? (node.args as string) : undefined

/** A check that conditions were published without: an export or import only warns of what it refuses. */
const sincePublished = (check: (value: string) => unknown) => (value: string) => {
    try {
        check(value)
    } catch (error) {
        const wrongArgument = (error as ExpressionError).code === 'EXP-200' && { code: 'EXP-121' }
        throw Object.assign(error as Error, { wasAllowed: true }, wrongArgument)
    }
}

/** A glob was checked for its brackets from the start, and is compiled since some were published. */
function checkGlob(glob: string): void {
    const pattern = globToRe2(glob)

    sincePublished(() => compiledGlob(glob, pattern, () => checkPattern(pattern, true)))(glob)
}

/**
 * Whether publishing took a range before this: it read numbers of any size, and no alternative past the first
 * that took 0.0.0.
 */
function takenOnce(range: string): boolean {
    const alternatives = withinLargest(range)
        .split('||')
        .map((each) => each.trim())

    if (alternatives.includes('')) return false

    try {
        // Stops where it stopped then.
        alternatives.some((each) => semverSatisfies('0.0.0', each))

        return true
    } catch {
        return false
    }
}

function checkRange(range: string): void {
    try {
        semverSatisfies('0.0.0', range)
    } catch (error) {
        throw Object.assign(error as Error, takenOnce(range) && { wasAllowed: true })
    }
}

const LITERAL_CHECKS = new Map<string, [number, (value: string) => unknown]>(
    [
        ...LITERALS.map(([name, index, check]) => [name, index, sincePublished(check)] as const),
        ['matches', 1, (pattern: string) => inCondition(() => checkPattern(pattern))] as const,
        ['glob', 1, checkGlob] as const,
        ['pathsChanged', 0, checkGlob] as const,
        ['semverSatisfies', 1, checkRange] as const,
        ['timeOfDay', 1, (zone: string) => timeOfDay(new Date(0), zone)] as const
    ].map(([name, index, check]) => [name, [index, check]])
)

const textOnly = (name: string) => {
    const message = `\`${name}()\` takes a string`

    return said('EXP-121.text', { params: { name }, message })
}

/** A literal that is certainly no text. */
const noText = (node: Node | undefined) =>
    node?.op === 'list' || node?.op === 'map' || (node?.op === 'value' && typeof node.args !== 'string')

/**
 * Patterns, globs, ranges, time zones, numbers, dates and durations written as literals are checked when the
 * expression is saved.
 */
function checkLiteralArguments(name: string, args: Node[]): void {
    const textAt = TEXT_ARGUMENT.get(name)

    if (textAt !== undefined && noText(args[textAt])) {
        const written = name === 'pathsChanged' ? ONE_GLOB : textOnly(name)

        throw Object.assign(new ExpressionError('EXP-121', written), { node: args[textAt] })
    }

    const [index, validate] = LITERAL_CHECKS.get(name) ?? []
    const value = index === undefined ? undefined : literal(args[index])

    if (value !== undefined && validate) {
        try {
            validate(value)
        } catch (error) {
            // Left out for the cap: the rest is read all the same.
            if (error instanceof OverCap) {
                unjudged = true

                return
            }

            throw Object.assign(error as Error, { node: args[index as number] })
        }
    }
}

/** What the library's lexer passes over: whitespace and `//` comments, and here `also` as well. */
function skip(source: string, from: number, also: string): number {
    let at = from

    while (at < source.length) {
        if (source.startsWith('//', at)) {
            const end = source.indexOf('\n', at)
            at = end === -1 ? source.length : end
        } else if (' \t\r\n'.includes(source[at] as string) || also.includes(source[at] as string)) {
            at += 1
        } else {
            break
        }
    }

    return at
}

/**
 * The offset just past `token`, which has to be the next thing written from `from`. Anything else means the
 * syntax tree does not say where a call stands, and the expression is refused rather than guessed at.
 */
function past(source: string, from: number, token: string, also = ''): number {
    const at = skip(source, from, also)

    if (!source.startsWith(token, at)) {
        const message = 'The expression cannot be read; write it more simply'

        throw new ExpressionError('EXP-100', said('EXP-100.unreadable', { message }))
    }

    return at + token.length
}

/**
 * The expression as it is compiled: as written, with the calls that Grant runs itself renamed where they
 * stand (D-07.19): matches() and pathsChanged() run on RE2, join() caps its result, and strict.ts has the
 * rest. The arguments of a conversion are wrapped. It is never written out again from the syntax tree: the
 * library's serializer drops parentheses that carry meaning.
 */
function renamed(source: string, root: Node): string {
    const edits: { start: number; end: number; text: string }[] = []

    const replace = (end: number, name: string, text: string) =>
        edits.push({ start: end - name.length, end, text })

    const visit = (value: unknown): void => {
        if (Array.isArray(value)) {
            value.forEach(visit)
        }

        if (!isNode(value)) {
            return
        }

        if (value.op === 'rcall') {
            const [name, receiver, args] = value.args as [string, Node, Node[]]
            const own = METHODS.get(name) ?? ownMethod(name, args.length)

            if (own) {
                // Between a receiver and its method there may be only the parentheses that close it.
                replace(past(source, past(source, receiver.end, '.', ')'), name), name, own)
            }
        } else if (value.op === 'call') {
            const [name, args] = value.args as [string, Node[]]

            if (name === 'has') {
                replace(past(source, value.start, name), name, 'grant_has')
            }

            if (CONVERSIONS.has(name) && args.length === 1) {
                const open = past(source, past(source, value.start, name), '(')
                // The call ends with its parenthesis.
                const close = past(source, value.end - 1, ')') - 1

                edits.push({ start: open, end: open, text: `grant_${name}(` })
                edits.push({ start: close, end: close, text: ')' })
            }

            if (name === 'pathsChanged') {
                const end = past(source, value.start, name)
                const open = past(source, end, '(')

                replace(end, name, 'grant_paths_changed')
                edits.push({ start: open, end: open, text: `${CHANGES_OF}.changedPaths, ` })
            }
        }

        visit(value.args)
    }

    visit(root)

    // From the left. What is inserted where a name starts goes ahead of what replaces the name.
    edits.sort((a, b) => a.start - b.start || a.end - b.end)

    let out = ''
    let copied = 0

    for (const edit of edits) {
        out += source.slice(copied, edit.start) + edit.text
        copied = edit.end
    }

    return out + source.slice(copied)
}

/**
 * The first renamed method given what is certainly not a string, by the types the checker put on the calls.
 * The library checks no argument of a method of a value whose type it does not know.
 */
function givenNoText(value: unknown): string | undefined {
    if (Array.isArray(value)) {
        for (const item of value) {
            const found = givenNoText(item)

            if (found) return found
        }

        return undefined
    }

    if (!isNode(value)) {
        return undefined
    }

    const { argTypes } = value as Node & { argTypes?: { kind: string; name: string }[] }
    const written =
        value.op === 'rcall' ? TEXT_METHODS.get((value.args as [string, Node, Node[]])[0]) : undefined

    // A parameter is a type that was never settled, as of an item of an empty list: it may be text.
    return written &&
        argTypes?.some(({ kind, name }) => kind !== 'param' && name !== 'string' && name !== 'dyn')
        ? written
        : givenNoText(value.args)
}

// ── Warnings: what compiles, and means something else than in CEL ──────────────────────────────────

/** The grouping of a syntax tree, with `==` and `!=` told apart from `<` no more than the probe below does. */
const shape = (value: unknown): string => {
    if (Array.isArray(value)) return value.map(shape).join()
    if (!isNode(value)) return String(value)

    return `${value.op === '==' || value.op === '!=' ? '<' : value.op}(${shape(value.args)})`
}

/**
 * `a == b < c` is `(a == b) < c` in CEL and `a == (b < c)` here: the parser is asked, with `<` for every `==`
 * and `!=`, which is how CEL ranks them.
 */
function groupedOtherwise(source: string, root: Node): boolean {
    let probe = source

    const visit = (value: unknown): void => {
        if (Array.isArray(value)) value.forEach(visit)
        if (!isNode(value)) return

        if (value.op === '==' || value.op === '!=') {
            const [left] = value.args as [Node, Node]
            const at = past(source, left.end, value.op, ')') - 2
            probe = `${probe.slice(0, at)}< ${probe.slice(at + 2)}`
        }

        visit(value.args)
    }

    visit(root)

    return probe !== source && shape(parseCel(probe)) !== shape(root)
}

/** A duration plus a time is a time in CEL; the library takes the sum for a duration. */
function durationFirst(value: unknown): boolean {
    if (Array.isArray(value)) return value.some(durationFirst)
    if (!isNode(value)) return false

    const [left, right] = (value.op === '+' ? value.args : []) as { checkedType?: { name: string } }[]

    return (
        (left?.checkedType?.name === 'google.protobuf.Duration' &&
            ['google.protobuf.Timestamp', 'dyn'].includes(right?.checkedType?.name ?? '')) ||
        durationFirst(value.args)
    )
}

const advice = (written: Written): Issue => ({ ...issue('EXP-124', written), severity: 'warning' })

const LIBRARY_CODES: Record<string, string> = {
    division_by_zero: 'EXP-201',
    modulo_by_zero: 'EXP-201',
    no_such_key: 'EXP-200',
    index_out_of_bounds: 'EXP-202',
    integer_overflow: 'EXP-206',
    no_matching_overload: 'EXP-121',
    no_such_overload: 'EXP-121',
    numeric_overflow: 'EXP-206',
    expected_token: 'EXP-101',
    unexpected_token: 'EXP-101',
    unterminated_string: 'EXP-102'
}

/**
 * A message may repeat a number or a text of any length. A long number is cut short, and a long message in
 * the middle: what is wrong is often said after what it quotes.
 */
const short = (text: string) =>
    text.replace(/\d{40,}/g, (digits) => `${digits.slice(0, 20)}…`).replace(/^(.{100}).+(.{100})$/su, '$1…$2')

/** A message cut short keeps its words only where every name they hold is still in what is left of it. */
function cutDown(message: string, words: Words | undefined) {
    const cut = short(message)
    const whole =
        cut === message ||
        Object.values(words?.params ?? {})
            .flat()
            .every((value) => typeof value !== 'string' || cut.includes(value))

    return { message: cut, words: whole ? words : undefined }
}

/**
 * Library errors become EXP issues. Ranges are kept only for errors in the source as written: after
 * functions are renamed, library positions point into the renamed source instead.
 */
function toIssue(error: unknown, fallback: string, original: boolean): Issue {
    const found = [error, (error as { cause?: unknown })?.cause].find(
        (item) => item instanceof ExpressionError
    ) as (ExpressionError & { node?: Node }) | undefined

    if (found) {
        const where = found.node ? range(found.node) : undefined
        const read = issue(found.code, cutDown(found.message, found.words), where)

        const { wasAllowed, together } = found

        return { ...read, ...(wasAllowed && { wasAllowed }), ...(together && { together }) }
    }

    const {
        code = '',
        message = String(error),
        summary,
        range: where
    } = error as { code?: string; message?: string; summary?: string; range?: Issue['range'] }
    const mapped = /maxAstNodes|maxDepth/.test(message) ? 'EXP-141' : (LIBRARY_CODES[code] ?? fallback)
    const told = summary ?? message.split('\n')[0] ?? message
    // What a user wrote, in a message about what was compiled. The library names the argument that was
    // inserted into pathsChanged() as well, which nobody wrote.
    const text = told.startsWith("found no matching overload for 'grant_paths_changed(")
        ? ONE_GLOB
        : told.replace(COMPILED_NAMES, (compiled) => WRITTEN.get(compiled) as string)
    let written: Written = text

    if (typeof text === 'string') {
        const { message: whole, words } = libraryWords(text)
        written = cutDown(whole, words)
    }

    return issue(mapped, written, original && where ? { start: where.start, end: where.end } : undefined)
}

/** Workers and browsers have performance.now(); fall back to Date where they do not. */
const clock: { now(): number } = (globalThis as { performance?: { now(): number } }).performance ?? Date

interface Compiled {
    program?: CompiledProgram
    issues: Issue[]
}

/** With the regexes that reading each asked for, which a cap is to be paid for again. */
const cache = new Map<string, { read: Compiled; patterns: readonly Asked[] }>()
/** Whether what is being compiled has had a literal left out. */
let unjudged = false

export function compileCel(source: string, context: ContextId): Compiled {
    // What is too long to be read is not worth keeping either, and its key would be as long.
    if (source.length > LIMITS.sourceChars) return compileUncached(source, context)

    const key = `${context}\u0000${source}`
    // One with a literal left out is kept for its own run only, so that another judges it.
    const left = unjudgedInRun<Compiled>()?.get(key)

    if (left) return left

    const hit = cache.get(key)

    // Under a cap, what is kept is paid for as if it were read now: read again where it cannot be.
    if (hit && affords(hit.patterns)) return hit.read

    unjudged = false

    const [result, patterns] = noting(() => compileUncached(source, context))

    if (unjudged) {
        unjudgedInRun<Compiled>()?.set(key, result)

        return result
    }

    if (cache.size >= 1000) {
        cache.delete(cache.keys().next().value as string)
    }

    cache.set(key, { read: result, patterns })

    return result
}

function compileUncached(source: string, context: ContextId): Compiled {
    if (source.length > LIMITS.sourceChars) {
        const max = LIMITS.sourceChars
        const message = `Expression is longer than ${max} characters`

        return { issues: [issue('EXP-140', said('EXP-140', { params: { max }, message }))] }
    }

    try {
        const parsed = base.parse(source).ast as Node
        const cost = inspect(parsed, { context, bound: new Set(), depth: 0 })

        if (!(cost <= LIMITS.cost)) {
            const max = LIMITS.cost
            const message = `Expression may exceed the cost budget (${cost} > ${max})`
            const over = issue('EXP-142', said('EXP-142', { params: { cost, max }, message }))
            const before = inspect(parsed, { context, bound: new Set(), depth: 0, asBefore: true })

            // Published while it was counted as less: a transfer only warns of it.
            return { issues: [before > LIMITS.cost ? over : { ...over, wasAllowed: true }] }
        }

        let compiled: ReturnType<Environment['parse']>

        try {
            compiled = environmentFor(context).parse(renamed(source, parsed))
        } catch (error) {
            // A place in the renamed source is not a place in the one written.
            return { issues: [toIssue(error, 'EXP-100', false)] }
        }

        const checked = checkProgram(compiled)

        if (!checked.valid) {
            return { issues: [toIssue(checked.error, 'EXP-120', false)] }
        }

        const wrong = givenNoText(compiled.ast)

        if (wrong) {
            return { issues: [issue('EXP-121', textOnly(wrong))] }
        }

        if (BOOLEAN_CONTEXTS.includes(context) && checked.type !== 'bool' && checked.type !== 'dyn') {
            const { message, words } = notBool(checked.type as string)

            return { issues: [issue('EXP-122', cutDown(message, words))] }
        }

        markProgram(compiled.ast)

        const given = allows(context, 'release')
            ? (activation: Record<string, unknown>) => ({ ...activation, [CHANGES_OF]: activation.release })
            : (activation: Record<string, unknown>) => activation
        const evaluate = (activation: Record<string, unknown>) =>
            guarded(compiled.ast, () => compiled(given(activation)))

        const issues = [
            ...(groupedOtherwise(source, parsed)
                ? [
                      advice(
                          said('EXP-124.grouping', {
                              message:
                                  'CEL reads `a == b < c` as `(a == b) < c`, Grant as `a == (b < c)`: add parentheses'
                          })
                      )
                  ]
                : []),
            ...(durationFirst(compiled.ast)
                ? [
                      advice(
                          said('EXP-124.duration', {
                              message:
                                  'A sum that starts with a duration is taken for a duration: where the other value is a time, write that first, as in `now + duration("1h")`'
                          })
                      )
                  ]
                : [])
        ]

        return { program: { source, context, cost, evaluate }, issues }
    } catch (error) {
        return { issues: [toIssue(error, 'EXP-100', true)] }
    }
}

/** CEL ints are bigint; Grant hands plain JSON numbers back to callers. */
function normalize(value: unknown): unknown {
    if (typeof value === 'bigint') {
        return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString()
    }

    if (value instanceof Map) {
        return Object.fromEntries([...value].map(([key, item]) => [String(key), normalize(item)]))
    }

    if (Array.isArray(value)) {
        return value.map(normalize)
    }

    // A map literal comes back as a plain object, with its ints still bigint.
    const proto = value !== null && typeof value === 'object' ? Object.getPrototypeOf(value) : undefined

    if (proto === Object.prototype || proto === null) {
        return Object.fromEntries(
            Object.entries(value as object).map(([key, item]) => [key, normalize(item)])
        )
    }

    return value
}

/**
 * The static cost bound only holds if lists are no longer than the sizes it assumed, and strings no longer
 * than MAX_STRING. Grant caps what it collects; this check makes the bound hold for anything else a
 * caller passes in.
 */
function findOversized(
    value: unknown,
    path: string,
    depth: number
): { path: string; size: number; bound: number; unit: 'characters' | 'items' } | undefined {
    if (typeof value === 'string') {
        return value.length > MAX_STRING
            ? { path, size: value.length, bound: MAX_STRING, unit: 'characters' }
            : undefined
    }

    if (depth > 32 || value === null || typeof value !== 'object' || value instanceof Date) {
        return undefined
    }

    // Every condition walks what it is given, lists of hundreds included: nothing is built on the way but
    // the path of what may hold something too long.
    if (Array.isArray(value)) {
        const bound = LIST_BOUNDS.get(path) ?? MAX_LIST

        if (value.length > bound) {
            return { path, size: value.length, bound, unit: 'items' }
        }

        for (const item of value) {
            const found = findOversized(item, path, depth + 1)
            if (found) return found
        }
    } else if (value instanceof Map) {
        for (const [key, item] of value) {
            const found = findOversized(item, `${path}.${String(key)}`, depth + 1)
            if (found) return found
        }
    } else {
        for (const key of Object.keys(value)) {
            const item = (value as Record<string, unknown>)[key]
            const short = typeof item === 'string' ? item.length <= MAX_STRING : typeof item !== 'object'

            if (short || item === null) continue

            const found = findOversized(item, path ? `${path}.${key}` : key, depth + 1)
            if (found) return found
        }
    }

    return undefined
}

export interface Evaluation {
    value?: unknown
    error?: Issue
    /** Wall time, recorded so slow expressions show up in project health (soft limit 5 ms). */
    ms: number
}

/** What of an activation a context is given, or why no program of it may run on that. */
function bounded(context: ContextId, activation: Record<string, unknown>) {
    const scoped: Record<string, unknown> = {}

    for (const namespace of CONTEXTS[context]) {
        if (namespace !== 'secrets' && Object.hasOwn(activation, namespace)) {
            scoped[namespace] = activation[namespace]
        }
    }

    const oversized = findOversized(scoped, '', 0)

    if (!oversized) return { scoped }

    const { path, size, unit, bound } = oversized
    const message = `Cost budget exceeded: \`${path}\` has ${size} ${unit}, more than ${bound}; give it fewer`
    const why = said('EXP-203.oversized', { params: { path, size, unit, bound }, message })

    return { error: { ...issue('EXP-203', why), oversized: path } }
}

const notBool = (type: string) => {
    const message = `Expression must return bool, not ${type}`

    return said('EXP-122', { params: { type }, message })
}

function run(
    program: CompiledProgram,
    given: ReturnType<typeof bounded>,
    work: WorkBudget | undefined
): Evaluation {
    if (given.error) {
        return { error: given.error, ms: 0 }
    }

    const started = clock.now()

    try {
        const value = normalize(spending(work, () => program.evaluate(given.scoped)))
        const ms = clock.now() - started

        if (BOOLEAN_CONTEXTS.includes(program.context) && typeof value !== 'boolean') {
            return { error: issue('EXP-122', notBool(typeof value)), ms }
        }

        return { value, ms }
    } catch (error) {
        return { error: toIssue(error, 'EXP-200', false), ms: clock.now() - started }
    }
}

/** `work` is the budget that the unit of work shares, where there is more to it than one condition. */
export function evaluateCel(
    program: CompiledProgram,
    activation: Record<string, unknown>,
    work?: WorkBudget
): Evaluation {
    return run(program, bounded(program.context, activation), work)
}

/**
 * {@link evaluateCondition} for many conditions of one activation, which is walked for its bounds once: it
 * must stay as it is while they are asked.
 */
export function conditionsOn(
    activation: Record<string, unknown>,
    context: ContextId = 'rule.when',
    work?: WorkBudget
) {
    let given: ReturnType<typeof bounded> | undefined

    return (source: string): boolean => {
        const { program, issues } = compileCel(source, context)

        if (!program) {
            throw new ExpressionError(issues[0]?.code ?? 'EXP-100', issues[0] ?? 'Invalid expression')
        }

        given ??= bounded(context, activation)

        const { value, error } = run(program, given, work)

        if (error) {
            const { together, oversized } = error

            throw Object.assign(new ExpressionError(error.code, error), { together, oversized })
        }

        return value as boolean
    }
}

/** Convenience for boolean contexts: compile, evaluate, and throw on any issue. */
export function evaluateCondition(
    source: string,
    activation: Record<string, unknown>,
    context: ContextId = 'rule.when',
    work?: WorkBudget
): boolean {
    return conditionsOn(activation, context, work)(source)
}
