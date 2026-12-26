// SPDX-License-Identifier: Apache-2.0
import { Environment } from '@marcbachmann/cel-js'
import { describe, expect, it, vi } from 'vitest'
import { compileCel, evaluateCel } from './cel.ts'
import { guard, guarded, isNamed, markProgram, registerInternals } from './cel-library.ts'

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
        vi.restoreAllMocks()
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
        // What is put in the caches goes through these, which a program of the library's own leads to.
        const program = new Environment({ unlistedVariablesAreDyn: true }).parse('a == b')
        program({ a: 1, b: 1 })
        const { candidates } = program.ast as unknown as { candidates: { registry: object } }
        const registry = Object.getPrototypeOf(candidates.registry)
        const types = ['getListType', 'getMapType'].map((name) => vi.spyOn(registry, name as never))
        const pairs = vi.spyOn(Object.getPrototypeOf(candidates), 'findBinaryOverload' as never)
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
        vi.restoreAllMocks()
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

        vi.restoreAllMocks()
        expect([...marked(compiled.ast)].sort()).toEqual([...seen].sort())
    })
})
