// SPDX-License-Identifier: Apache-2.0
import { Environment } from '@marcbachmann/cel-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { celDefinitions, compileCel, evaluateCel } from './cel.ts'
import {
    checkProgram,
    guard,
    guarded,
    isNamed,
    keepKnownNames,
    markProgram,
    registerInternals,
    spent
} from './cel-library.ts'

afterEach(() => {
    vi.restoreAllMocks()
})

/** The classes of the library that are not exported, by way of a program of its own. */
function internals() {
    const program = new Environment({ unlistedVariablesAreDyn: true }).parse('a == b')
    program({ a: 1, b: 1 })
    const { candidates } = program.ast as unknown as {
        candidates: { registry: { getType(name: string): object } }
    }

    return {
        registry: Object.getPrototypeOf(candidates.registry),
        candidates: Object.getPrototypeOf(candidates),
        Type: candidates.registry.getType('list').constructor
    }
}

/** Has `source` parsed give `instead` of the library's program, as a library that works another way would. */
function answering(source: string, instead: (program: object) => unknown) {
    const { parse } = Environment.prototype

    vi.spyOn(Environment.prototype, 'parse').mockImplementation(function (this: Environment, written) {
        if (written !== source) return parse.call(this, written)

        return instead(parse.call(this, 'true')) as ReturnType<typeof parse>
    })
}

describe('the guard on the library’s evaluator', () => {
    const setUp = () => {
        const env = new Environment()
        registerInternals(env)
        env.registerVariable('v', 'dyn')
        const evaluator = guard(env)
        const compiled = env.parse('v[v.key] + 1.0')
        compiled.check()
        markProgram(compiled.ast)

        return { evaluator, evaluate: () => guarded(compiled.ast, () => compiled({ v: { key: 'a', a: 1 } })) }
    }

    it('sees the keys of a program as it runs', () => {
        expect(setUp().evaluate()).toBe(2)
    })

    // Were an update of the library to run nodes some other way, what guards them would not run either.
    it('refuses an evaluation it saw nothing of', () => {
        const { evaluator, evaluate } = setUp()

        delete (evaluator as { run?: unknown }).run

        expect(evaluate).toThrow(expect.objectContaining({ code: 'EXP-203' }))
    })

    // A call names its argument through this, and an operator does not: both have to reach the override.
    it('refuses to start where the library names a type some other way', () => {
        const evaluator = guard(registerInternals(new Environment())) as unknown as { debugType: unknown }

        vi.spyOn(Object.getPrototypeOf(evaluator), 'debugRuntimeType' as never).mockImplementation(function (
            this: { debugType: (value: unknown) => unknown },
            value: unknown
        ) {
            return this.debugType(value)
        } as never)

        expect(() => guard(registerInternals(new Environment()))).toThrow('names the type of a value')
    })

    it('refuses to start where a check goes about the registry some other way', () => {
        // A check that asks the registry for nothing, as one of a library that keeps its types elsewhere.
        answering('size([[1]]) + size({"a": [1]}) == 3', (program) =>
            Object.assign(program, { check: () => ({ valid: true, type: 'bool' }) })
        )

        expect(() => guard(registerInternals(new Environment()))).toThrow('candidates of a check')
    })

    it('refuses to start where the parser asks for the macro of a call some other way', () => {
        answering('grant_probe()', (program) => program)

        expect(() => keepKnownNames(registerInternals(new Environment()))).toThrow('the macro of a call')
    })
})

// The library keeps every type it names, and its choice of operator for each two of them, for as long as the
// process lives.
describe('the types the library keeps', () => {
    let seed = 1
    const below = (limit: number) => {
        seed = (seed * 48_271) % 2_147_483_647

        return seed % limit
    }
    const LEAVES = [1, 'a', true, null, 1n, new Uint8Array(1), new Date(0)]
    /** Nested up to twelve deep, as lists and maps in any order, around any kind of value. */
    const nested = () => {
        let value: unknown = LEAVES[below(LEAVES.length)]

        for (let level = below(13); level > 0; level -= 1) value = below(2) ? [value] : { a: value }

        return value
    }

    it('are few, however many ways the values are nested', () => {
        // What is put in the caches goes through these.
        const { registry, candidates } = internals()
        const types = ['getListType', 'getMapType'].map((name) => vi.spyOn(registry, name as never))
        const pairs = vi.spyOn(candidates, 'findBinaryOverload' as never)
        const { program: condition } = compileCel(
            'release.items.all(i, i.a != i.b || size([i.a]) == 0 || true)',
            'rule.when'
        )

        for (let run = 0; run < 400; run += 1) {
            const items = Array.from({ length: 50 }, () => ({ a: nested(), b: nested() }))
            const out = evaluateCel(condition as NonNullable<typeof condition>, {
                release: { items },
                now: new Date(0)
            })

            expect(out.value).toBe(true)
        }

        const named = new Set(types.flatMap((spy) => spy.mock.results.map(({ value }) => value)))
        const chosen = new Set((pairs.mock.calls as unknown[][]).map(([a, b]) => `${a} ${b}`))

        // Twenty thousand pairs of values: of two levels there are under a hundred names to be had.
        expect(named.size).toBeGreaterThan(10)
        expect(named.size).toBeLessThan(100)
        expect(chosen.size).toBeLessThan(4000)
    })

    /** A list or a map written to `depth`, around any kind of literal. */
    const literal = (depth: number): string => {
        const leaves = ['1', '1u', '1.5', '"a"', 'b"a"', 'true', 'null', 'now', 'duration("1s")']

        if (depth === 0) return leaves[below(leaves.length)] as string

        const inner = literal(depth - 1)
        const key = ['1', '1u', '"a"', 'true'][below(4)] as string

        return below(2) ? `[${inner}]` : `{${key}: ${inner}}`
    }

    it('are few, however deep and varied the literals of the conditions that are checked', () => {
        // What the library itself names is what it keeps: a check's own types do not go through these.
        const { registry } = internals()
        const types = ['getListType', 'getMapType'].map((name) => vi.spyOn(registry, name as never))

        for (let run = 0; run < 1000; run += 1) {
            // A list built by a macro nests as one that is written does. The comparison goes last: a
            // check stops where it fails.
            compileCel(
                `size([${literal(12)}, ${literal(12)}]) > 0 || size([${literal(2)}].map(x, [x]).map(y, {1: y})) > ${run} || ${literal(1 + below(4))} == ${literal(1 + below(4))}`,
                'rule.when'
            )
        }

        const named = new Set(types.flatMap((spy) => spy.mock.results.map(({ value }) => value)))

        expect(named.size).toBeGreaterThan(20)
        expect(named.size).toBeLessThan(250)
    })

    // Were one declared, a check would make a second object of it, and the two would not be taken for one.
    it('hold no list or map among those that are declared', () => {
        const declared = celDefinitions('rule.when').functions.flatMap(
            ({ returnType, receiverType, params }) => [
                returnType,
                receiverType ?? '',
                ...params.map(({ type }) => type)
            ]
        )
        const program = new Environment({ unlistedVariablesAreDyn: true }).parse('a == b')
        program({ a: 1, b: 1 })
        const { registry } = (program.ast as unknown as { candidates: { registry: object } }).candidates
        const operators = ['!_', '-_', '!=', '==', 'in', '+', '-', '*', '/', '%', '<', '<=', '>', '>=']

        for (const op of operators) {
            const { declarations } = (
                registry as { operatorCandidates(op: string): { declarations: Record<string, object>[] } }
            ).operatorCandidates(op)

            for (const { leftType, rightType, returnType } of declarations) {
                declared.push(...[leftType, rightType, returnType].filter(Boolean).map(String))
            }
        }

        expect(declared.filter((name) => name.includes('<')).length).toBeGreaterThan(3)
        expect(declared.filter((name) => /<.*</.test(name))).toEqual([])
    })

    // What picks an operator or a function is the kind of a value, and of what a list holds.
    const release = {
        a: [[[[1]]]],
        same: [[[[1]]]],
        b: [[[['x']]]],
        m: { x: { y: { z: 1 } } },
        other: { x: { y: { z: 'z' } } },
        words: ['a', 'b'],
        lists: [['a']],
        maps: [{ x: [1] }]
    }

    it.each([
        'release.a == release.same',
        'release.a == release.b',
        'release.a != release.b',
        'release.m == release.other',
        'release.m != release.m',
        'release.a == release.m',
        'release.a[0] in release.a',
        'release.b in [release.a]',
        'release.a in [release.b, release.same]',
        '{"x": [1.0]} in release.maps',
        '"x" in release.m',
        'size(release.a + release.b)',
        'size([[[["y"]]]] + release.a)',
        '[release.a] == [release.same]',
        'size(release.a) + size(release.m)',
        'release.words.join(",")',
        'release.lists.join(",")',
        'release.a + release.m',
        'release.a < release.b',
        '!release.a',
        'release.m ? 1 : 2',
        'release.a || false',
        'int(release.a)'
    ])('answers as the library does, however deep the values are: %s', (source) => {
        const outcome = (evaluate: () => unknown) => {
            try {
                const value = evaluate()

                // An int leaves Grant as a number.
                return { value: typeof value === 'bigint' ? Number(value) : value }
            } catch {
                return 'failed'
            }
        }
        const { program } = compileCel(source, 'input.default')
        const out = evaluateCel(program as NonNullable<typeof program>, { release, now: new Date(0) })
        const library = new Environment({ unlistedVariablesAreDyn: true })

        expect(out.error ? 'failed' : { value: out.value }).toEqual(
            outcome(() => library.evaluate(source, { release }))
        )
    })
})

describe('a check that cannot take back what it made', () => {
    it('is over all the same', () => {
        const { registry } = guard(registerInternals(new Environment())) as unknown as {
            registry: { getType(name: string): object; getListType(item: object): object }
        }
        const nested = () => registry.getListType(registry.getListType(registry.getType('int')))
        const shared = nested()
        const unreadable = {
            op: 'value',
            args: '',
            get candidates(): never {
                throw new RangeError('Maximum call stack size exceeded')
            }
        }

        expect(() => checkProgram({ ast: unreadable as never, check: () => undefined })).toThrow(RangeError)
        // While a check runs it is given types of its own, which are not the ones everything shares.
        expect(nested()).toBe(shared)
    })
})

// Grant charges for naming a value where it marked the node; the library is watched for where it does.
describe('the values the library names', () => {
    /** The names of the variables whose node is marked. */
    function marked(node: unknown, found = new Set<string>()): Set<string> {
        if (Array.isArray(node)) {
            for (const each of node) marked(each, found)
        } else if (typeof node === 'object' && node !== null && 'op' in node && 'args' in node) {
            if (node.op === 'id' && isNamed(node)) found.add(node.args as string)
            marked(node.args, found)
        }

        return found
    }

    it.each([
        '!a',
        '-a',
        ...['==', '!=', 'in', '+', '-', '*', '/', '%', '<', '<=', '>', '>='].map((op) => `a ${op} b`),
        'a || b',
        'a && b',
        'a ? b : c',
        'size(a)',
        'dyn(a)',
        'a.size()',
        'a.contains(b)',
        '[a, b]',
        '[a, b].size()',
        '{"k": a}',
        'a.k',
        'a[b]',
        'a.all(x, b)',
        'a.exists(x, b)',
        'a.exists_one(x, b)',
        'a.filter(x, b)',
        'a.map(x, b)',
        'a.map(x, b, c)'
    ])('are those of the nodes that are charged: %s', (source) => {
        const named = new Set<unknown>()
        const probe = guard(registerInternals(new Environment())) as unknown as object
        const library = Object.getPrototypeOf(probe) as { debugTypeDeep: (value: unknown) => unknown }
        const { debugTypeDeep } = library
        let depth = 0

        vi.spyOn(library, 'debugTypeDeep').mockImplementation(function (this: unknown, value: unknown) {
            // What a list or a map holds is named on the way, and charged with it.
            if (depth === 0) named.add(value)
            depth += 1
            try {
                return debugTypeDeep.call(this, value)
            } finally {
                depth -= 1
            }
        })

        // Set up once it is watched: the guard takes hold of the method as it finds it.
        const env = new Environment()
        registerInternals(env)
        for (const name of ['a', 'b', 'c']) env.registerVariable(name, 'dyn')
        guard(env)
        const compiled = env.parse(source)
        compiled.check()
        markProgram(compiled.ast)
        const seen = new Set<string>()
        // The guard's own look at the library is not the program's.
        named.clear()

        // Each a map, true, false or a key, in every combination: which of them is named can turn on it.
        const values = () => [{ k: 1 }, true, false, 'k']

        for (const a of values()) {
            for (const b of values()) {
                for (const c of values()) {
                    named.clear()

                    try {
                        guarded(compiled.ast, () => compiled({ a, b, c }))
                    } catch {
                        // Most of the combinations are of the wrong kinds.
                    }

                    for (const [name, value] of Object.entries({ a, b, c })) {
                        if (typeof value === 'object' && named.has(value)) seen.add(name)
                    }
                }
            }
        }

        expect([...marked(compiled.ast)].sort()).toEqual([...seen].sort())
    })
})

describe('what is kept of a condition that was read', () => {
    it('is nothing for a name the parser has not heard of', () => {
        const { registry } = internals()
        const asked = vi.spyOn(registry, 'functionCandidates' as never)

        for (let run = 0; run < 20; run += 1) {
            const { issues } = compileCel(
                `unheard${run}(1) || "a".unheard${run}() || all${run}(2)`,
                'rule.when'
            )

            expect(issues).toMatchObject([{ code: 'EXP-121' }])
        }

        const kept = (asked.mock.calls as unknown as [boolean, string][]).filter(([, name]) =>
            /\d$/.test(name)
        )

        expect(kept).toEqual([])
    })

    it('is nothing of what is too long to be read', () => {
        const long = `${'1'.repeat(3000)} == 1`
        const first = compileCel(long, 'rule.when')

        expect(first.issues).toMatchObject([{ code: 'EXP-140' }])
        expect(compileCel(long, 'rule.when')).not.toBe(first)
    })

    // The library leaves on the tree of a program the list it went through last, and all that it was given.
    // It keeps what it picked for each type, or two, that it was asked about.
    const node = globalThis as unknown as {
        process: {
            getBuiltinModule(id: 'node:v8'): {
                setFlagsFromString(flags: string): void
                queryObjects(of: unknown, options: { format: 'count' | 'summary' }): unknown
            }
            getBuiltinModule(id: 'node:vm'): { runInNewContext(code: string): () => void }
        }
        setTimeout(done: () => void, ms: number): void
    }
    node.process.getBuiltinModule('node:v8').setFlagsFromString('--expose-gc')
    const collect = node.process.getBuiltinModule('node:vm').runInNewContext('gc')

    it.each([
        'release.items.all(i, i != "")',
        'release.items.exists(i, i == "z")',
        'release.items.all(i, ["a", "b"].exists(j, j == i))',
        'size(release.items.filter(i, true)) > 0 && release.items.exists_one(i, i == "a")',
        // Which fails part of the way through.
        'release.items.all(i, i > 1)'
    ])('is nothing of what a run of it was given: %s', async (source) => {
        const { program } = compileCel(source, 'rule.when')
        const run = () => {
            const items = ['a', 'b']
            evaluateCel(program as NonNullable<typeof program>, { release: { items }, now: new Date(0) })

            return new WeakRef(items)
        }
        const kept = run()

        // What a WeakRef was made of is held until the task that made it is done.
        await new Promise<void>((done) => node.setTimeout(done, 0))
        collect()

        expect(spent).toBeGreaterThan(0)
        expect(kept.deref()).toBeUndefined()
    })

    // Every operator that takes what it is given, over each two kinds of value, in conditions that are kept.
    const KINDS = ['1', '1u', '1.5', '"a"', 'null', '[1]', '[["a"]]', '{"a": 1}']
        .map((value) => `dyn(${value})`)
        .join()
    const PICKING = ['==', '!=', '<', '+', '-', 'in'].map((op) => `dyn(a ${op} b) == 0`).join(' || ')
    const conditions = (n: number) => [
        `[${KINDS}].all(a, [${KINDS}].all(b, ${PICKING} || true)) || ${n} == -1`,
        `[[[[7]]]] + [[[[8]]]] == release.x || [[[[1]]]] != release.x || size([[[[2]]]]) > ${n}`,
        `[[[[[3]]]]].all(x, x == x) && [[[["a"]]]].exists(x, x in [x]) && [[[[4]]]].exists_one(x, true) && ${n} > -1`,
        `size([[[[5]]]].map(y, [y]).filter(z, size(z) > 0).map(w, w != [], {1: w})) > ${n} || -dyn(${n}) == 0`,
        `[{"a": [[[1]]]}].all(m, has(m.a)) && size({[[[now]]]: {"b": [[[1]]]}}) > ${n} && [[["c"]]][0][0].join() == "c"`
    ]

    it('is nothing that was made to check it, also once it has run', async () => {
        const { candidates, Type } = internals()
        const v8 = node.process.getBuiltinModule('node:v8')
        const run = (n: number) => {
            for (const source of conditions(n)) {
                const { program, issues } = compileCel(source, 'rule.when')

                expect(issues.filter(({ severity }) => severity === 'error')).toEqual([])
                evaluateCel(program as NonNullable<typeof program>, { release: { x: [1] }, now: new Date(0) })
            }
        }
        const settle = async () => {
            await new Promise<void>((done) => node.setTimeout(done, 0))
            collect()
        }
        const pickers = () => v8.queryObjects(candidates.constructor, { format: 'count' }) as number
        // Alive with more in it than the kinds of what it holds, which is what a run names.
        const deep = () =>
            (v8.queryObjects(Type, { format: 'summary' }) as string[])
                .map((each) => /\bname: '([^']*)'/.exec(each)?.[1] ?? each)
                .map((name) => name.replace(/^dyn<(.*)>$/, '$1'))
                .filter((name) => /<[^>]*</.test(name.replace(/list<dyn>|map<dyn, dyn>/g, 'x')))
                // Declared by the library, for a constant of its own.
                .filter((name) => name !== 'map<string, map<string, type>>')

        await settle()

        // Other tests have run programs of the library’s own, which keep what they name.
        const earlier = deep().length

        run(0)
        await settle()

        const before = pickers()

        for (let n = 1; n <= 10; n += 1) run(n)
        await settle()

        expect(deep().length).toBeLessThanOrEqual(earlier)
        // Fifty programs more, and what is picked from is still only what everything shares.
        expect(pickers() - before).toBeLessThan(5)
    })
})
