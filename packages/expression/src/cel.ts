// SPDX-License-Identifier: Apache-2.0
// CEL conditions for rules, visibility, input defaults and routing (.plan/07 §3–§8), on
// @marcbachmann/cel-js behind this wrapper (D-04). The wrapper enforces what the library does not:
//
// - the subset: no cel.bind, type(), reserved names or optional syntax, comprehensions nested ≤ 2;
// - per-context namespaces, so rules can never read actor, inputs or run (D-07.3);
// - RE2 for every regex: the library's matches() uses the backtracking JS engine (ReDoS), so calls to
//   matches() and pathsChanged() are rewritten to RE2-backed functions before compiling;
// - a static cost bound. The library cannot count cost or stop mid-evaluation, so a program is only
//   accepted if its worst case, over the largest lists Grant ever passes in, fits the budget.

import { type ASTNode, Environment } from '@marcbachmann/cel-js'
import { serialize } from '@marcbachmann/cel-js/serialize'
import { allows, CONTEXTS, type ContextId, isNamespace } from './contexts.ts'
import {
    globMatches,
    globToRe2,
    joinStrings,
    MAX_STRING,
    re2,
    re2Matches,
    replaceAll,
    semver,
    semverCompare,
    semverSatisfies,
    timeOfDay
} from './functions.ts'
import { ExpressionError, type Issue, issue } from './issues.ts'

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
const LIST_BOUNDS: Record<string, number> = {
    'release.changes': MAX_FACT_CHANGES,
    'release.authors': 100,
    'release.changedPaths': 1000,
    'actor.roles': 20
}
const DEFAULT_LIST_BOUND = 100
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

const base = new Environment({ limits: { maxAstNodes: LIMITS.astNodes } })
    .registerFunction('grant_re2_matches(string, string): bool', (value: string, pattern: string) =>
        re2Matches(value, pattern)
    )
    .registerFunction('grant_paths_changed(list, string): bool', (paths: unknown[], glob: string) =>
        paths.some((path) => typeof path === 'string' && globMatches(path, glob))
    )
    .registerFunction('string.replace(string, string): string', replaceAll)
    .registerFunction('grant_join(list): string', (list: unknown[]) => joinStrings(list))
    .registerFunction('grant_join(list, string): string', joinStrings)
    .registerFunction('string.glob(string): bool', (value: string, glob: string) => globMatches(value, glob))
    .registerFunction('semver(string): map', (value: string) => new Map(Object.entries(semver(value))))
    .registerFunction('semverCompare(string, string): int', semverCompare)
    .registerFunction('semverSatisfies(string, string): bool', semverSatisfies)
    .registerFunction('timeOfDay(google.protobuf.Timestamp, string): string', timeOfDay)

const environments = new Map<ContextId, Environment>()

function environmentFor(context: ContextId): Environment {
    let env = environments.get(context)

    if (!env) {
        env = base.clone()

        for (const namespace of CONTEXTS[context]) {
            if (namespace !== 'secrets') {
                env.registerVariable(namespace, namespace === 'now' ? 'google.protobuf.Timestamp' : 'dyn')
            }
        }

        environments.set(context, env)
    }

    return env
}

/** The expression as written, before anything is rewritten; throws on what does not parse. */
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
                throw Object.assign(new ExpressionError('EXP-130', `\`${name}\` is not allowed`), { node })
            }

            if (!isNamespace(name)) {
                throw Object.assign(new ExpressionError('EXP-110', `Unknown identifier \`${name}\``), {
                    node
                })
            }

            if (!allows(walk.context, name) || name === 'secrets') {
                throw Object.assign(new ExpressionError('EXP-111', `\`${name}\` is not available here`), {
                    node
                })
            }

            return 1
        }
        case '.?':
        case '[?]':
            throw Object.assign(
                new ExpressionError('EXP-130', 'Optional syntax is not allowed; use has() and null'),
                { node }
            )
        case 'call': {
            const [name, args] = node.args as [string, Node[]]

            if (name === 'type' || name.startsWith(RESERVED_PREFIX)) {
                throw Object.assign(new ExpressionError('EXP-130', `\`${name}()\` is not allowed`), { node })
            }

            checkLiteralArguments(name, args)

            if (name === 'pathsChanged') {
                if (!allows(walk.context, 'release')) {
                    throw Object.assign(
                        new ExpressionError(
                            'EXP-111',
                            '`pathsChanged()` reads the release, which is not available here'
                        ),
                        { node }
                    )
                }

                // One glob match per changed path.
                return 2 + (LIST_BOUNDS['release.changedPaths'] ?? MAX_LIST) + children(args)
            }

            return 2 + children(args)
        }
        case 'rcall': {
            const [name, receiver, args] = node.args as [string, Node, Node[]]

            if (COMPREHENSIONS.has(name) && isNode(args[0]) && args[0].op === 'id') {
                if (walk.depth >= LIMITS.comprehensionDepth) {
                    throw Object.assign(
                        new ExpressionError(
                            'EXP-130',
                            `Comprehensions nested deeper than ${LIMITS.comprehensionDepth} are not allowed`
                        ),
                        { node }
                    )
                }

                const variable = args[0].args as string
                const iterations =
                    receiver.op === 'list' || receiver.op === 'map'
                        ? (receiver.args as unknown[]).length
                        : (LIST_BOUNDS[pathOf(receiver) ?? ''] ?? DEFAULT_LIST_BOUND)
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

/** Patterns, globs, ranges and time zones written as literals are checked when the expression is saved. */
function checkLiteralArguments(name: string, args: Node[]): void {
    const check: Record<string, [number, (value: string) => unknown]> = {
        matches: [1, re2],
        glob: [1, globToRe2],
        pathsChanged: [0, globToRe2],
        semverSatisfies: [1, (range) => semverSatisfies('0.0.0', range)],
        timeOfDay: [1, (zone) => timeOfDay(new Date(0), zone)]
    }
    const [index, validate] = check[name] ?? []
    const value = index === undefined ? undefined : literal(args[index])

    if (value !== undefined && validate) {
        try {
            validate(value)
        } catch (error) {
            throw Object.assign(error as Error, { node: args[index as number] })
        }
    }
}

/**
 * Routes regex work to RE2 (x.matches(p) → grant_re2_matches(x, p), pathsChanged(g) → over
 * release.changedPaths) and list joins to a size-capped join (D-07.19).
 */
function rewrite(node: unknown, changedPaths: Node): unknown {
    if (Array.isArray(node)) {
        return node.map((item) => rewrite(item, changedPaths))
    }

    if (!isNode(node)) {
        return node
    }

    if (node.op === 'rcall' && (node.args as unknown[])[0] === 'matches') {
        const [, receiver, args] = node.args as [string, Node, Node[]]

        return {
            ...node,
            op: 'call',
            args: [
                'grant_re2_matches',
                [rewrite(receiver, changedPaths), ...args.map((arg) => rewrite(arg, changedPaths))]
            ]
        }
    }

    if (node.op === 'rcall' && (node.args as unknown[])[0] === 'join') {
        const [, receiver, args] = node.args as [string, Node, Node[]]

        return {
            ...node,
            op: 'call',
            args: [
                'grant_join',
                [rewrite(receiver, changedPaths), ...args.map((arg) => rewrite(arg, changedPaths))]
            ]
        }
    }

    if (node.op === 'call' && (node.args as unknown[])[0] === 'pathsChanged') {
        const [, args] = node.args as [string, Node[]]

        return {
            ...node,
            args: ['grant_paths_changed', [changedPaths, ...args.map((arg) => rewrite(arg, changedPaths))]]
        }
    }

    return { ...node, args: rewrite(node.args, changedPaths) }
}

const LIBRARY_CODES: Record<string, string> = {
    division_by_zero: 'EXP-201',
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
 * Library errors become EXP issues. Ranges are kept only for errors in the source as written: after the
 * RE2 rewrite, library positions point into the rewritten source instead.
 */
function toIssue(error: unknown, fallback: string, original: boolean): Issue {
    const found = [error, (error as { cause?: unknown })?.cause].find(
        (item) => item instanceof ExpressionError
    ) as (ExpressionError & { node?: Node }) | undefined

    if (found) {
        return issue(found.code, found.message, found.node ? range(found.node) : undefined)
    }

    const {
        code = '',
        message = String(error),
        summary,
        range: where
    } = error as { code?: string; message?: string; summary?: string; range?: Issue['range'] }
    const mapped = /maxAstNodes|maxDepth/.test(message) ? 'EXP-141' : (LIBRARY_CODES[code] ?? fallback)
    const text = summary ?? message.split('\n')[0] ?? message

    return issue(mapped, text, original && where ? { start: where.start, end: where.end } : undefined)
}

/** Workers and browsers have performance.now(); fall back to Date where they do not. */
const clock: { now(): number } = (globalThis as { performance?: { now(): number } }).performance ?? Date

const cache = new Map<string, { program?: CompiledProgram; issues: Issue[] }>()

export function compileCel(
    source: string,
    context: ContextId
): { program?: CompiledProgram; issues: Issue[] } {
    const key = `${context}\u0000${source}`
    const hit = cache.get(key)

    if (hit) {
        return hit
    }

    const result = compileUncached(source, context)

    if (cache.size >= 1000) {
        cache.delete(cache.keys().next().value as string)
    }

    cache.set(key, result)

    return result
}

function compileUncached(source: string, context: ContextId): { program?: CompiledProgram; issues: Issue[] } {
    if (source.length > LIMITS.sourceChars) {
        return { issues: [issue('EXP-140', `Expression is longer than ${LIMITS.sourceChars} characters`)] }
    }

    try {
        const parsed = base.parse(source).ast as Node
        const cost = inspect(parsed, { context, bound: new Set(), depth: 0 })

        if (cost > LIMITS.cost) {
            return {
                issues: [issue('EXP-142', `Expression may exceed the cost budget (${cost} > ${LIMITS.cost})`)]
            }
        }

        const env = environmentFor(context)
        const changedPaths = base.parse('release.changedPaths').ast as Node
        const compiled = env.parse(serialize(rewrite(parsed, changedPaths) as ASTNode))
        const checked = compiled.check()

        if (!checked.valid) {
            return { issues: [toIssue(checked.error, 'EXP-120', false)] }
        }

        if (BOOLEAN_CONTEXTS.includes(context) && checked.type !== 'bool' && checked.type !== 'dyn') {
            return { issues: [issue('EXP-122', `Expression must return bool, not ${checked.type}`)] }
        }

        return {
            program: { source, context, cost, evaluate: (activation) => compiled(activation) },
            issues: []
        }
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
): { path: string; size: number; bound: number; unit: string } | undefined {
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
        const bound = LIST_BOUNDS[path] ?? MAX_LIST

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

    return oversized
        ? {
              error: issue(
                  'EXP-203',
                  `Cost budget exceeded: \`${oversized.path}\` has ${oversized.size} ${oversized.unit}, more than ${oversized.bound}`
              )
          }
        : { scoped }
}

function run(program: CompiledProgram, given: ReturnType<typeof bounded>): Evaluation {
    if (given.error) {
        return { error: given.error, ms: 0 }
    }

    const started = clock.now()

    try {
        const value = normalize(program.evaluate(given.scoped))
        const ms = clock.now() - started

        if (BOOLEAN_CONTEXTS.includes(program.context) && typeof value !== 'boolean') {
            return { error: issue('EXP-122', `Expression must return bool, not ${typeof value}`), ms }
        }

        return { value, ms }
    } catch (error) {
        return { error: toIssue(error, 'EXP-200', false), ms: clock.now() - started }
    }
}

export function evaluateCel(program: CompiledProgram, activation: Record<string, unknown>): Evaluation {
    return run(program, bounded(program.context, activation))
}

/**
 * {@link evaluateCondition} for many conditions of one activation, which is walked for its bounds once: it
 * must stay as it is while they are asked.
 */
export function conditionsOn(activation: Record<string, unknown>, context: ContextId = 'rule.when') {
    let given: ReturnType<typeof bounded> | undefined

    return (source: string): boolean => {
        const { program, issues } = compileCel(source, context)

        if (!program) {
            throw new ExpressionError(
                issues[0]?.code ?? 'EXP-100',
                issues[0]?.message ?? 'Invalid expression'
            )
        }

        given ??= bounded(context, activation)

        const { value, error } = run(program, given)

        if (error) {
            throw new ExpressionError(error.code, error.message)
        }

        return value as boolean
    }
}

/** Convenience for boolean contexts: compile, evaluate, and throw on any issue. */
export function evaluateCondition(
    source: string,
    activation: Record<string, unknown>,
    context: ContextId = 'rule.when'
): boolean {
    return conditionsOn(activation, context)(source)
}
