// SPDX-License-Identifier: Apache-2.0
// Grant takes over how the library under conditions names and keeps types (cel-library.ts). Each condition
// here is compiled and run both by Grant and by the same engine with the library left as it is: publishing
// has to say the same of it, and a run has to come to the same.
import { describe, expect, it, vi } from 'vitest'
import { compileCel, evaluateCel } from './cel.ts'
import type { ContextId } from './contexts.ts'

// Loaded once more, with nothing of the library taken over.
vi.resetModules()
vi.doMock('./cel-library.ts', async (original) => ({
    ...(await original<typeof import('./cel-library.ts')>()),
    guard: () => undefined,
    keepKnownNames: (env: unknown) => env,
    checkProgram: (program: { check(): unknown }) => program.check(),
    markProgram: () => undefined,
    guarded: (_root: unknown, evaluate: () => unknown) => evaluate()
}))
const library = await import('./cel.ts')
vi.doUnmock('./cel-library.ts')

const activation = { release: { tag: 'a.b', x: [[1]], y: 'a', createdAt: new Date(0) }, now: new Date(1000) }

/** What publishing says of `source`, and what a run of it comes to. */
function both(engine: typeof library, source: string, context: ContextId) {
    const { program, issues } = engine.compileCel(source, context)

    if (!program) return { issues }

    const { value, error } = engine.evaluateCel(program, activation)

    // A message of a run may name a type less deeply.
    return { issues, came: error ? error.code : value }
}

const ours = { compileCel, evaluateCel } as unknown as typeof library

const same = (source: string, context: ContextId = 'rule.when') =>
    expect(both(ours, source, context), source).toEqual(both(library, source, context))

describe('a condition is published and run as the library alone would have it', () => {
    it.each([
        // A part of a literal beside a value of the same type that is written out.
        '[[1, 2], [3, 4]].exists(p, size(release.tag) in [p[0], 5])',
        'size([{"prod": {"min": 2}}["prod"].min, 3]) == 2',
        '[[1,2]].exists(p, {"a": p[0], "b": 5}.a == 1)',
        '[[["a"]]][0][0].join() == "a"',
        '[[[[1]]]][0][0][0][0] + 1 == 2',
        // Wrong inside a list or a map.
        'release.tag.split(".") in [[1, 2]]',
        '[1] == ["a"]',
        '[[1]] == [["a"]]',
        '[[1]] != [["a"]]',
        '[["a"]] in [[1]]',
        '[[1]] + [["a"]] == []',
        '[[1]].all(x, x[0] == "a")',
        '[[1]][0][0] + "a" == ""',
        '[{"a": 1}].all(m, m.a.startsWith("x"))',
        '[[1], ["a"]].size() == 2',
        '[1].map(x, [x]).map(y, y[0] + "a") == []',
        '[[[true]]][0][0][0]',
        '[["a"]][0][0]',
        'release.tag in [["a"]][0]',
        '{"a": {"b": 1}} == {"a": {"b": "1"}}',
        '{"a": {"b": 1}}.a.b.startsWith("1")',
        '{{"k": 1}.k: [[1]]} == {1: [["a"]]}',
        // A type with a placeholder is written out by naming what it holds.
        '{[][0]: [[1]]} + 1',
        '{[[1]]: [][0]} + 1',
        // Ternaries.
        '(release.y == "a" ? [[1]] : [["a"]]) == []',
        '(release.y == "a" ? [[1]] : [[2]]) == [[1]]',
        '(release.y == "a" ? [[1]] : []) == [[1]]',
        '(release.y == "a" ? {"a": [1]} : {"a": ["1"]}).a == []',
        // Macros over nested literals.
        '[[1, 2], [3]].all(p, p.all(q, q > 0))',
        '[[["a"]]].map(x, x[0]).exists(y, y[0] == 1)',
        '[[1, 2]].map(x, x.filter(y, y > 1)) == [[2]]',
        '[{"a": [1]}].exists_one(m, m.a == [1])',
        '[[1]].map(x, x, [x]) == [[["a"]]]',
        // `+` of lists, maps in maps, empty literals beside full ones.
        '[[1]] + [[2]] == [[1], [2]]',
        '[[1]] + [] == [[1]]',
        '[[], [1]] == [[], [1]]',
        '[[1], []] == [[1], []]',
        '[[]] + [[1]] == [[2]]',
        '[[]] == [["a"]]',
        '[{}, {"a": 1}] == [{}]',
        '[{"a": []}, {"a": [1]}] == []',
        '[[], ["a"]] + [[1]] == []',
        '{"a": {"b": {"c": 1}}}.a.b.c == "x"',
        '{[1]: {[2]: 3}} == {[1]: {[2]: "3"}}',
        // What says nothing of its type beside what does.
        '[dyn(1), 2].size() == 2',
        '[[dyn(1)], [2]].size() == 2',
        '{"a": dyn([1]), "b": [2]}.a == [1]',
        '[release.x, [["a"]]].size() == 2',
        '[[1]] == release.x',
        'release.x + [["a"]] == []',
        '[[1]][0] + release.x == []',
        // Functions, called on what is nested and given it.
        'size([[1]]) == size([["a"]])',
        '[[1]].contains([1])',
        '[["a"]][0].join(".") == "a"',
        '[[1]][0].join(".") == "1"',
        '"a".matches([["a"]][0])',
        'semver([["1.0.0"]][0]).major == 1',
        'timestamp([["a"]]) == now',
        '![[true]]',
        '-[[1]] == 1',
        // Sums with a duration first, of which publishing warns where the other value may be a time.
        'now - release.createdAt > duration("1h") + {"prod": {"grace": duration("2h")}}["prod"].grace',
        'duration("1h") + [[duration("2h")]][0][0] > duration("1m")',
        'duration("1h") + [[now]][0][0] > now',
        'duration("1h") + [[dyn(now)]][0][0] > now'
    ])('%s', (source) => {
        same(source)
        same(source, 'input.default')
    })

    let seed = 1
    const below = (limit: number) => {
        seed = (seed * 48_271) % 2_147_483_647

        return seed % limit
    }
    const pick = <Item>(items: readonly Item[]) => items[below(items.length)] as Item
    const LEAVES = [
        ...['1', '2u', '1.5', '"a"', 'b"a"', 'true', 'null', '[]', '{}', 'dyn(1)'],
        ...['now', 'duration("1h")', 'release.y', 'release.x']
    ]

    const value = (depth: number): string => {
        if (depth === 0) return pick(LEAVES)

        const inner = () => value(depth - 1)

        return pick([
            () => `[${inner()}]`,
            () => `[${inner()}, ${inner()}]`,
            () => `{${pick(['"a"', '1', 'true'])}: ${inner()}}`,
            () => `{"a": ${inner()}, "b": ${inner()}}`,
            () => `[${inner()}][0]`,
            () => `{"a": ${inner()}}.a`,
            () => `(release.y == "a" ? ${inner()} : ${inner()})`,
            () => `(${inner()} + ${inner()})`,
            () => `[${inner()}].map(v${depth}, [v${depth}])`,
            () => pick(LEAVES)
        ])()
    }

    const CONDITIONS = [
        () => `${value(3)} == ${value(3)}`,
        () => `${value(2)} != ${value(2)}`,
        () => `${value(2)} in ${value(3)}`,
        () => `size(${value(3)}) > 0`,
        () => `[${value(2)}].all(x, x == ${value(2)})`,
        () => `[${value(2)}].exists(x, ${value(1)} in [x, ${value(1)}])`,
        () => value(4),
        () => `duration("1h") + ${value(2)} > ${value(1)}`
    ]

    it('whatever is nested in whatever', () => {
        let taken = 0

        for (let run = 0; run < 3000; run += 1) {
            const source = pick(CONDITIONS)()
            const context = pick(['rule.when', 'input.default'] as const)

            same(source, context)
            if (compileCel(source, context).program) taken += 1
        }

        // Both a good share that is taken and a good share that is refused.
        expect(taken).toBeGreaterThan(300)
        expect(taken).toBeLessThan(2700)
    })
})

describe('a condition whose types double at every step', () => {
    /** Each map holds the one before as its key and as its value: the name of its type is twice as long. */
    const doubling = (steps: number) => {
        let source = '[1]'

        for (let step = 0; step < steps; step += 1) source += `.map(v${step}, {v${step}: v${step}})`

        return `size(${source}) > 0`
    }

    it('is refused before the names fill the memory', () => {
        const [found] = compileCel(doubling(22), 'rule.when').issues

        // Taken once, at the price of gigabytes: a transfer only warns of it.
        expect(found).toMatchObject({ code: 'EXP-141', wasAllowed: true })
        expect(found?.message).toContain('too long to check')
    })

    // A result that is refused is kept with what it says.
    it('says of a long type no more than of anything else that is long', () => {
        const [found] = compileCel(doubling(8).slice('size('.length, -') > 0'.length), 'rule.when').issues

        expect(found?.code).toBe('EXP-122')
        expect(found?.message.length).toBeLessThanOrEqual(201)
    })

    it('is taken where the names stay short', () => {
        expect(compileCel(doubling(8), 'rule.when').issues).toEqual([])
    })

    // The parser takes a depth of 250, and a type is named in the more characters the deeper it is.
    it.each([
        ['a list', '['.repeat(240), '1', ']'.repeat(240)],
        ['a map', '{1: '.repeat(200), '1', '}'.repeat(200)]
    ])('takes %s that is nested as deep as anyone could write it', (_name, open, inner, close) => {
        expect(compileCel(`size(${open}${inner}${close}) == 1`, 'rule.when').issues).toEqual([])
    })
})
