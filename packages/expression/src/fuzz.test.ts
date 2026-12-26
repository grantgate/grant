// SPDX-License-Identifier: Apache-2.0
// Fuzz of the CEL parser and evaluator (.plan/07 §14): nothing is thrown but what the engine reports, nothing
// runs or grows past its limits, and no expression reads what a value inherits. `pnpm test` runs it briefly
// with a fixed seed; the Fuzz workflow runs it far longer each night. Set FUZZ_RUNS and FUZZ_SEED to repeat
// one. Without a seed, and in the Fuzz workflow, a property stops after FUZZ_MINUTES, however many runs
// were asked for, so that one that hangs still says its case before the job is over. Each says how many ran.
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CALLABLE } from './calls.ts'
import { compileCel, evaluateCel, LIMITS } from './cel.ts'
import { BUDGET, spent } from './cel-library.ts'
import { CONTEXTS, type ContextId } from './contexts.ts'

// The test runs on Node; the package's own types stay free of it.
type Vm = {
    createContext(sandbox: object): object
    Script: new (code: string) => { runInContext(context: object, options: { timeout: number }): unknown }
}
const node = globalThis as unknown as {
    process: {
        env: Record<string, string | undefined>
        stdout: { write(text: string): void }
        getBuiltinModule(id: 'node:vm'): Vm
    }
}
const vm = node.process.getBuiltinModule('node:vm')

// A run that repeats a seed goes through every case, unless it is told a time: the one looked for is among
// them. Shrinking a case that hangs takes as long as the hang each time, so elsewhere what was found by the
// limit is what is reported.
const MINUTES = Number(node.process.env.FUZZ_MINUTES || (node.process.env.FUZZ_SEED ? 0 : 5))
const SETTINGS = {
    numRuns: Number(node.process.env.FUZZ_RUNS || 500),
    seed: Number(node.process.env.FUZZ_SEED || 20_261_226),
    ...(MINUTES > 0 && { interruptAfterTimeLimit: MINUTES * 60_000 })
}

/** Runs `property`, and says how many cases it came to: one that the limit stops passes with fewer. */
function run<Case>(name: string, property: fc.IProperty<Case>): void {
    const details = fc.check(property, SETTINGS)

    if (details.failed) throw new Error(fc.defaultReportMessage(details), { cause: details.errorInstance })

    // The environment's console does not reach the job's log.
    node.process.stdout.write(`${name}: ${details.numRuns} of ${SETTINGS.numRuns} cases ran\n`)
}
/** What only a hang reaches: a whole budget takes about a second on an idle machine. */
const TOO_LONG_MS = 20_000
// A test's limit ends well after its property's own. Where a property has none, as for a seed that is repeated
// and goes through every case, the test has none either.
const TIMEOUT = { timeout: MINUTES > 0 ? (MINUTES + 20) * 60_000 : 0 }

const sandbox: { work?: () => unknown } = {}
const isolate = vm.createContext(sandbox)
const call = new vm.Script('work()')

/** Cuts `work` off: a test timeout cannot stop what never yields. One context serves every call. */
const cutOff = <T>(work: () => T) => {
    sandbox.work = work

    return call.runInContext(isolate, { timeout: TOO_LONG_MS }) as T
}

const PROTOTYPES: object[] = [Object, Array, String, Number, Boolean, BigInt, Date, Map, Set, Function].map(
    (type) => type.prototype
)

// ── What an expression reads ───────────────────────────────────────────────────────────────────────

const NAMES = ['a', 'tag', 'list', 'size', 'constructor', 'toString', 'valueOf', '__proto__', 'zzcanary']
const name = fc.constantFrom(...NAMES)
const text = fc.string({ unit: 'binary', maxLength: 12 })
const scalar = fc.oneof(fc.constant(null), fc.boolean(), fc.double(), fc.integer(), text, name)
const { value: data } = fc.letrec<{ value: unknown }>((tie) => ({
    value: fc.oneof(
        { maxDepth: 3, depthIdentifier: 'data' },
        scalar,
        fc.array(tie('value'), { maxLength: 4 }),
        fc.dictionary(name, tie('value'), { maxKeys: 4 })
    )
}))
const values = (date: fc.Arbitrary<unknown>) =>
    fc.record({
        release: fc.record({
            tag: data,
            key: name,
            createdAt: date,
            list: fc.array(data, { maxLength: 6 }),
            fields: fc.dictionary(name, data, { maxKeys: 5 }),
            changes: fc.array(fc.record({ author: scalar }), { maxLength: 4 }),
            changedPaths: fc.array(text, { maxLength: 5 })
        }),
        project: fc.record({ vars: fc.dictionary(name, text, { maxKeys: 3 }), timezone: text }),
        environment: data,
        action: data,
        actor: fc.record({ login: text, roles: fc.array(text, { maxLength: 3 }) }),
        inputs: fc.dictionary(name, data, { maxKeys: 4 }),
        event: data,
        now: date
    })
const context = fc.constantFrom(...(Object.keys(CONTEXTS) as ContextId[]))

/** Every list and text as long as an activation may have it. */
const LONG = 'a'.repeat(65_536)
const largest = () => ({
    release: {
        tag: LONG,
        createdAt: new Date(0),
        list: Array.from({ length: 1000 }, (_, i) => `item-${i}`),
        changes: Array.from({ length: 250 }, (_, i) => ({ author: `dev-${i}` })),
        changedPaths: Array.from({ length: 1000 }, (_, i) => `apps/web/src/${'a'.repeat(80)}${i}`),
        authors: Array.from({ length: 100 }, (_, i) => ({ login: `dev-${i}` }))
    },
    inputs: { tag: LONG },
    now: new Date(0)
})
/** The values of most runs are small, so that many are tried; one in twenty has the largest. */
const sized = (date: fc.Arbitrary<unknown>) =>
    fc.oneof<fc.WeightedArbitrary<Record<string, unknown>>[]>(
        { weight: 19, arbitrary: values(date) },
        { weight: 1, arbitrary: fc.constant(largest()) }
    )

// ── Expressions ────────────────────────────────────────────────────────────────────────────────────

const TOKENS = [
    ...['release', 'now', 'inputs', 'event', 'secrets', 'v', 'tag', 'list', 'createdAt', ...NAMES],
    ...['.', '[', ']', '(', ')', '{', '}', ',', ':', '?', ' ', '\n', '//', '"', "'", '\\', '`', '$', '🚀'],
    ...['+', '-', '*', '/', '%', '!', '&&', '||', '==', '!=', '<', '<=', ' in ', '.?', '[?', 'r', 'b', 'u'],
    ...['1', '0', '9223372036854775808', '1.5e309', '0x', 'true', 'null', '"a"'],
    ...['has', 'all', 'exists', 'exists_one', 'map', 'filter', 'cel', 'bind', 'type', 'dyn', 'grant_'],
    ...['size', 'int', 'uint', 'double', 'string', 'bytes', 'timestamp', 'duration', 'matches', 'glob'],
    ...['pathsChanged', 'semver', 'semverCompare', 'semverSatisfies', 'timeOfDay', 'join', 'split'],
    ...['replace', 'substring', 'json', 'hex', 'base64']
]

const LITERALS = [
    ...['0', '1', '-1', '2.5', '1e308', '9223372036854775807', '-9223372036854775808', '1u', 'true', 'null'],
    ...['"1.2.3-rc.1"', 'bytes("{\\"a\\": [1, {\\"b\\": null}]}")'],
    ...['""', '"a"', '"*"', '"a/**"', '"(a+)+$"', '"^1.0"', '"UTC"', '"Asia/Bangkok"', 'r"\\d+"', 'b"x"'],
    ...['[]', '[1, 2]', '["a"]', '{}', '{"a": 1}', `"${'a'.repeat(200)}"`]
]
const ROOTS = [
    ...['release', 'release.tag', 'release.list', 'release.fields', 'release.changes', 'release.key'],
    ...['project.vars', 'environment', 'action', 'actor.roles', 'inputs', 'event'],
    ...['release.changedPaths', 'release.tag.split("")', '[release]', '["__proto__"]', 'cel']
]
const TIMES = [
    'now',
    'release.createdAt',
    'duration("1h")',
    'timestamp("2026-01-01T00:00:00Z")',
    'duration("2562047h")'
]
const VARIABLES = ['v', 'w', 'constructor', 'toString', 'valueOf']
const OPERATORS = ['+', '-', '*', '/', '%', '==', '!=', '<', '<=', '>', '>=', '&&', '||', 'in']
const MACROS = ['all', 'exists', 'exists_one', 'map', 'filter']
const FUNCTIONS = [
    ...['size', 'int', 'uint', 'double', 'string', 'bool', 'bytes', 'dyn', 'semver', 'pathsChanged']
]
const PAIRED = ['semverCompare', 'semverSatisfies', 'timeOfDay']
const TIME_FUNCTIONS = ['timestamp', 'duration']
const METHODS = [
    ...['matches', 'startsWith', 'endsWith', 'contains', 'glob', 'split', 'join', 'replace', 'indexOf'],
    ...['lastIndexOf', 'substring', 'at']
]
const BARE_METHODS = ['lowerAscii', 'upperAscii', 'trim', 'size', 'string', 'json', 'hex', 'base64']
const TIME_METHODS = [
    ...['getDate', 'getDayOfMonth', 'getDayOfWeek', 'getDayOfYear', 'getFullYear', 'getHours'],
    ...['getMilliseconds', 'getMinutes', 'getMonth', 'getSeconds']
]

/** Expressions that mostly parse, over `atoms`, calling `functions` and `methods`. */
function expressions(atoms: string[], functions: string[], methods: string[]): fc.Arbitrary<string> {
    return fc.letrec<{ e: string }>((tie) => ({
        e: fc.oneof(
            { maxDepth: 4, depthIdentifier: 'expression' },
            fc.constantFrom(...atoms, ...VARIABLES),
            fc.tuple(tie('e'), fc.constantFrom(...OPERATORS), tie('e')).map((parts) => parts.join(' ')),
            fc.tuple(fc.constantFrom('!', '-', ''), tie('e')).map(([unary, a]) => `${unary}(${a})`),
            fc.tuple(tie('e'), tie('e'), tie('e')).map(([c, a, b]) => `${c} ? ${a} : ${b}`),
            fc.tuple(tie('e'), name).map(([a, key]) => `${a}.${key}`),
            fc.tuple(tie('e'), name).map(([a, key]) => `${a}["${key}"]`),
            fc.tuple(tie('e'), tie('e')).map(([a, key]) => `${a}[${key}]`),
            fc.tuple(fc.constantFrom(...ROOTS), name).map(([root, key]) => `has(${root}.${key})`),
            fc
                .tuple(tie('e'), fc.constantFrom(...MACROS), fc.constantFrom(...VARIABLES), tie('e'))
                .map(([range, macro, variable, body]) => `${range}.${macro}(${variable}, ${body})`),
            // A comprehension over the variable of another: the shape whose cost is the product.
            fc
                .tuple(tie('e'), fc.constantFrom(...MACROS), fc.constantFrom(...VARIABLES), tie('e'))
                .map(([range, macro, variable, body]) => {
                    return `[${range}].${macro}(${variable}, ${variable}.${macro}(u, ${body}))`
                }),
            fc.tuple(fc.constantFrom(...functions), tie('e')).map(([call, a]) => `${call}(${a})`),
            fc
                .tuple(fc.constantFrom(...PAIRED), tie('e'), tie('e'))
                .map(([call, a, b]) => `${call}(${a}, ${b})`),
            fc.tuple(tie('e'), fc.constantFrom(...BARE_METHODS)).map(([a, method]) => `${a}.${method}()`),
            // Read as what a method of bytes is called on.
            fc
                .tuple(tie('e'), fc.constantFrom(...BARE_METHODS))
                .map(([a, method]) => `bytes(${a}).${method}()`),
            // What the library expands by name, whatever it is called on.
            fc
                .tuple(tie('e'), fc.constantFrom(...VARIABLES), tie('e'), tie('e'))
                .map(([range, variable, held, body]) => `${range}.bind(${variable}, ${held}, ${body})`),
            fc
                .tuple(tie('e'), fc.constantFrom(...methods), tie('e'))
                .map(([a, method, b]) => `${a}.${method}(${b})`)
        )
    })).e
}

const anything = expressions(
    [...LITERALS, ...ROOTS, ...TIMES],
    [...FUNCTIONS, ...TIME_FUNCTIONS],
    [...METHODS, ...TIME_METHODS]
)
/** One shape repeated, past the limits on length, depth and size. */
const repeated = fc
    .tuple(
        fc.constantFrom(
            ['(', '1', ')'],
            ['[', '1', ']'],
            ['{"a":', '1', '}'],
            ['!', 'true', ''],
            ['-', '1', ''],
            ['size(', '""', ')'],
            ['', 'true', '&&true'],
            ['', '1', '+1'],
            ['', 'release', '.a'],
            ['', 'release', '[0]'],
            ['', 'true', '?1:2'],
            ['[1].all(v,', 'true', ')']
        ),
        fc.integer({ min: 1, max: 700 })
    )
    .map(([[open, middle, close], times]) => open.repeat(times) + middle + close.repeat(times))

const SOURCES: [kind: string, source: fc.Arbitrary<string>][] = [
    ['any text', fc.string({ unit: 'binary', maxLength: LIMITS.sourceChars + 100 })],
    ['tokens in any order', fc.array(fc.constantFrom(...TOKENS), { maxLength: 60 }).map((t) => t.join(''))],
    ['expressions', anything],
    ['long and deep ones', repeated]
]

/** What reviews of the engine found, as it was written then: each has to be refused or answered. */
const WIDE = '[B-\\\\x{1E942}]'.repeat(30)
const doubled = (seed: string) =>
    Array.from({ length: 30 }).reduce<string>((inner) => `[${inner}].map(a, a + a)[0]`, seed)

const FOUND = [
    'release.bind(release, release + release, true)',
    '[release.list].all(cel, cel.bind(v, v + v, v == v))',
    'release[["__proto__"]] != null',
    'dyn(now)[["__proto__"]] != null',
    '[1].all(x, dyn(now)[["getTime"]] != null)',
    'has(release.createdAt.getTime)',
    'release.tag.split("").map(c, release.tag.split("")).map(d, d + d).size() > 0',
    `size(${doubled('[1]')}) > 0`,
    `size(${doubled('"ab"')}) > 0`,
    `size(${doubled('bytes("ab")')}) > 0`,
    '[release.list].all(constructor, constructor.all(y, y != ""))',
    '[release.list].all(toString, toString.all(y, y != ""))',
    '[release].all(release, pathsChanged("a"))',
    '[1].all(grant_release, pathsChanged("a"))',
    '[release].all(r, r.changedPaths.all(p, p != ""))',
    `release.changedPaths.all(p, p.matches("(?i)${WIDE}" + p) || true)`,
    'release.tag.lastIndexOf(release.tag + "b") < 0',
    'release.changedPaths.exists(p, release.tag.replace("a", "") == p || release.tag.lowerAscii() == p)',
    'uint("") + uint("0b11") == 0u',
    'duration("h") == duration("1h")',
    'timestamp("2026-01-01T00:00:00.123456+07:00") > now',
    'duration("1h") + release.createdAt > duration("1h")'
]

// ── Properties ─────────────────────────────────────────────────────────────────────────────────────

/** A value handed back holds no function and no prototype, and nothing longer than may be built. */
function inert(value: unknown): void {
    expect(typeof value).not.toBe('function')
    expect(PROTOTYPES).not.toContain(value)

    if (typeof value === 'string') expect(value.length).toBeLessThanOrEqual(65_536)
    if (Array.isArray(value)) expect(value.length).toBeLessThanOrEqual(10_000)

    if (value instanceof Uint8Array) {
        expect(value.length).toBeLessThanOrEqual(4 * 65_536)

        return
    }

    if (value !== null && typeof value === 'object') {
        for (const item of Object.values(value)) inert(item)
    }
}

const accessor = Object.getOwnPropertyDescriptor(Object.prototype, '__proto__') as PropertyDescriptor

/** How often `work` reads `__proto__`, the one name under which a value hands out its prototype. */
function prototypeReads(work: () => void): number {
    let reads = 0

    Object.defineProperty(Object.prototype, '__proto__', {
        ...accessor,
        get() {
            reads += 1

            return accessor.get?.call(this)
        }
    })

    try {
        work()
    } finally {
        Object.defineProperty(Object.prototype, '__proto__', accessor)
    }

    return reads
}

/** Compiles and evaluates, holding both to what the engine promises. */
function check(source: string, at: ContextId, activation: Record<string, unknown>): void {
    const { program, issues } = cutOff(() => compileCel(source, at))

    for (const found of issues) {
        expect(found.code).toMatch(/^EXP-\d{3}$/)
        expect(typeof found.message).toBe('string')
    }

    if (!program) {
        expect(issues.map(({ severity }) => severity)).toContain('error')

        return
    }

    // Also false of a cost that is no number.
    expect(program.cost).toBeLessThanOrEqual(LIMITS.cost)

    let result: ReturnType<typeof evaluateCel> | undefined

    expect(
        prototypeReads(() => (result = cutOff(() => evaluateCel(program, activation)))),
        source
    ).toBe(0)

    // What passes the budget is refused, whatever else it would have come to.
    if (result?.error?.code !== 'EXP-203') expect(spent, source).toBeLessThanOrEqual(BUDGET)

    if (result?.error) {
        expect(result.error.code).toMatch(/^EXP-\d{3}$/)
    } else {
        inert(result?.value)
    }
}

describe('fuzz', () => {
    it.each(SOURCES)(
        'throws nothing and keeps its limits for %s',
        (kind, source) => {
            run(kind, fc.property(source, context, sized(fc.date({ noInvalidDate: true })), check))
        },
        TIMEOUT.timeout
    )

    // An optional's methods aside, which no expression can reach.
    it('generates a call of everything a condition can call', () => {
        const generated = new Set(
            [FUNCTIONS, PAIRED, TIME_FUNCTIONS, METHODS, BARE_METHODS, TIME_METHODS, MACROS, ['has']].flat()
        )
        const never = [...CALLABLE.function, ...CALLABLE.method].filter((called) => !generated.has(called))

        expect(never.sort()).toEqual(['hasValue', 'none', 'of', 'value'])
    })

    it.each(FOUND)('keeps them for %s', (source) => {
        for (const at of ['rule.when', 'input.default'] as const) check(source, at, largest())
    })

    // A name that every prototype answers to, and counts who asks. Times are left out: the library looks a
    // name up on them as on any object, where only `__proto__` gives anything, watched above.
    describe('reads of what a value inherits', () => {
        let reads = 0

        beforeAll(() => {
            for (const prototype of PROTOTYPES) {
                Object.defineProperty(prototype, 'zzcanary', {
                    configurable: true,
                    get() {
                        reads += 1

                        return 'inherited'
                    },
                    // An object that is given the name keeps it as its own.
                    set(value: unknown) {
                        Object.defineProperty(this, 'zzcanary', {
                            value,
                            writable: true,
                            enumerable: true,
                            configurable: true
                        })
                    }
                })
            }
        })

        afterAll(() => {
            for (const prototype of PROTOTYPES) delete (prototype as { zzcanary?: unknown }).zzcanary
        })

        const source = expressions([...LITERALS, ...ROOTS], FUNCTIONS, METHODS)

        it(
            'makes none, for any expression of data',
            () => {
                run(
                    'expressions of data',
                    fc.property(source, context, values(fc.constant(null)), (written, at, activation) => {
                        reads = 0
                        check(written, at, activation)
                        expect(reads, written).toBe(0)
                    })
                )
            },
            TIMEOUT.timeout
        )
    })
})
