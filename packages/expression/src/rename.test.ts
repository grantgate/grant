// SPDX-License-Identifier: Apache-2.0
// What runs is what was written (D-07.19): the only change made to a source before it is compiled is the name
// of the calls Grant runs itself. Writing it out again from the syntax tree lost parentheses, so that a guard
// could pass where it should refuse.
import { Environment } from '@marcbachmann/cel-js'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { compileCel, evaluateCel, evaluateCondition, LIMITS } from './cel.ts'
import type { ContextId } from './contexts.ts'
import { globMatches } from './functions.ts'

const PROPERTY_TIMEOUT = 60_000
const SEED = 20_261_226

const activation = () => ({
    release: {
        i: 3n,
        flag: true,
        s: 'a🚀b',
        tag: 'v1.2.3',
        nil: null,
        version: { major: 2n, minor: 1n, prerelease: null },
        revision: 3n,
        list: ['a', 'b'],
        matches: 'm',
        join: ['q'],
        changedPaths: ['apps/api/main.ts']
    },
    environment: { protected: false }
})

function run(source: string, context: ContextId = 'input.default') {
    const { program, issues } = compileCel(source, context)

    if (!program) {
        return { code: issues[0]?.code, message: issues[0]?.message }
    }

    const { value, error } = evaluateCel(program, activation())

    return error ? { code: error.code, message: error.message } : { value }
}

describe('parentheses', () => {
    it.each([
        ['10 - (2 - 3)', 11],
        ['1 - (2 + 3)', -4],
        ['2 * (7 % 4)', 6],
        ['7 % (5 * 2)', 7],
        ['release.flag != (release.nil != null)', true],
        ['true == (1 == 2)', false],
        ['-(release.flag ? 1 : 2)', -1]
    ])('%s is %s', (source, value) => {
        expect(run(source)).toEqual({ value })
    })

    // Both of these answered true when the parentheses were lost.
    it.each([
        'release.version.major - (release.version.minor - release.revision) < 4',
        'environment.protected != (release.version.prerelease != null)'
    ])('keeps a guard refusing: %s', (source) => {
        expect(evaluateCondition(source, activation())).toBe(false)
    })
})

describe('numbers and text are compiled as written', () => {
    it.each([
        ['0.0000000001 > 0.0', true],
        ['0.1234567891 == 0.123456789', false],
        ['1000000000000000000000.0 > 1.0', true],
        ['"🚀".size() == 1 && release.s.contains("🚀")', true],
        ['r"\\d" == "\\\\d"', true]
    ])('%s is %s', (source, value) => {
        expect(run(source)).toEqual({ value })
    })
})

describe('renaming in place', () => {
    it.each([
        'release.tag.matches("^v")',
        'release.tag . matches ( "^v" )',
        '(release.tag).matches("^v")',
        '((release.tag + "x") ).matches("x$")',
        'release.tag\r\n// .matches("zz")\r\n.matches("^v")',
        'release.tag // one\n . // two\n matches // three\n ("^v")',
        '"🚀.matches(" != "" && release.s.matches("🚀")',
        '".matches(" + "pathsChanged(" == ".matches(pathsChanged(" && release.tag.matches("v")',
        'release.matches == "m" && release.matches.matches("m")',
        'release.join.join(",") == "q"',
        'release.list.map(x, x.matches("a") ? x : "z").join("-") == "a-z"',
        'release.list.all(join, join.matches("[ab]"))',
        '[release.list.join(), "x"].join(release.list.join("")) == "ababx"',
        'pathsChanged("apps/**")',
        'pathsChanged ( "apps/**" )',
        'pathsChanged// one\r\n(// two\n"apps/**")',
        '"🎉" != "" && pathsChanged("apps/**")',
        '!pathsChanged("zz/**") && (pathsChanged("apps/**") || false)',
        '["x"].exists(p, pathsChanged("apps/**"))',
        'pathsChanged(pathsChanged("apps/**") ? "apps/**" : "zz/**")',
        'pathsChanged( pathsChanged("zz/**") ? "zz/**" : "apps/**" )',
        'pathsChanged(pathsChanged(pathsChanged("zz/**") ? "zz" : "apps/**") ? "apps/**" : "zz")',
        'release.tag.matches(release.tag) && release.list.join(string(1)) == "a1b"',
        'release.list.all(x, x.matches(x + ""))',
        // Nothing says what an item of an empty list is, so it may be text: a list of patterns, empty for now.
        '![].exists(p, release.tag.matches(p))',
        '![].exists(p, release.list.join(p) == "")',
        '!{}.exists(k, release.tag.matches(k))',
        '![[]].exists(l, l.exists(p, release.tag.matches(p)))',
        '!([] + []).exists(p, release.tag.matches(p))',
        '![].exists(p, pathsChanged(p))'
    ])('runs %j', (source) => {
        expect(run(source, 'rule.when')).toEqual({ value: true })
    })

    it.each([
        ['1.matches("a")', "found no matching overload for 'int.matches(string)'"],
        ['release.tag.matches(1)', '`matches()` takes a string'],
        ['release.tag.matches("a" == "b")', '`matches()` takes a string'],
        ['release.tag.matches(1 + 1)', '`matches()` takes a string'],
        ['release.tag.matches(-1)', '`matches()` takes a string'],
        ['release.list.all(x, x.matches(1 + 1))', '`matches()` takes a string'],
        ['release.list.join(1) == ""', '`join()` takes a string'],
        ['release.list.join(size(release.list)) == ""', '`join()` takes a string'],
        ['pathsChanged()', '`pathsChanged()` takes one glob, as a string'],
        ['pathsChanged("a", "b")', '`pathsChanged()` takes one glob, as a string'],
        ['pathsChanged(1)', '`pathsChanged()` takes one glob, as a string'],
        ['pathsChanged(1 + 1)', '`pathsChanged()` takes one glob, as a string'],
        // An item that is a list is one whatever it holds.
        ['[[]].exists(p, release.tag.matches(p))', '`matches()` takes a string']
    ])('refuses %s in the words it was written in', (source, said) => {
        expect(compileCel(source, 'rule.when').issues).toEqual([
            expect.objectContaining({ code: 'EXP-121', severity: 'error', message: said })
        ])
    })

    it.each([
        ['release.flag && release.tag.matches(1)', '1'],
        ['release.flag && release.tag.matches(["a"])', '["a"]'],
        ['release.list.join(true) == ""', 'true'],
        ['release.flag && pathsChanged(null)', 'null']
    ])('says where the argument that is no text stands in %s', (source, written) => {
        const start = source.lastIndexOf(written)

        expect(compileCel(source, 'rule.when').issues).toMatchObject([
            { code: 'EXP-121', range: { start, end: start + written.length } }
        ])
    })

    it('says the paths are no list, not that the glob is wrong, where there is none', () => {
        const at = (source: string, changedPaths: unknown) => {
            const { program } = compileCel(source, 'rule.when')

            return program && evaluateCel(program, { release: { changedPaths, n: 3 } }).error
        }

        expect(at('pathsChanged("apps/**")', null)).toMatchObject({
            code: 'EXP-121',
            message: '`release.changedPaths` is not a list'
        })
        expect(at('pathsChanged(release.n)', [])).toMatchObject({
            code: 'EXP-121',
            message: '`pathsChanged()` takes one glob, as a string'
        })
    })

    it('reads the paths of the release, whatever a comprehension names its variable', () => {
        const under = (paths: string) => `[{"changedPaths": ${paths}}].exists(release, pathsChanged("db/**"))`

        expect(run(under('["db/x"]'), 'rule.when')).toEqual({ value: false })
        expect(run(under('["db/x"]').replace('db/**', 'apps/**'), 'rule.when')).toEqual({ value: true })
    })

    it('fails for want of the paths only where they are read', () => {
        const facts = { release: { tag: 'v1' } }

        expect(evaluateCondition('false && pathsChanged("a")', facts)).toBe(false)
        expect(() => evaluateCondition('!pathsChanged("a")', facts)).toThrowError(
            expect.objectContaining({ code: 'EXP-200' })
        )
    })

    it('counts the limit on what was written, not on what is added to it', () => {
        // `true` this many times and one call: each is a node, with one for each `&&` and two for the call.
        const written = (trues: number) =>
            [...Array(trues).fill('true'), 'pathsChanged("apps/**")'].join('&&')
        const most = (LIMITS.astNodes - 2) / 2

        expect(run(written(most), 'rule.when')).toEqual({ value: true })
        expect(compileCel(written(most + 1), 'rule.when').issues).toEqual([
            expect.objectContaining({ code: 'EXP-141' })
        ])
    })
})

// ── Properties ─────────────────────────────────────────────────────────────────────────────────────

type Tree = { text: string[]; args: Tree[]; level: number }

/** How tightly each form binds, loosest first: every relation is one level, as in the CEL grammar. */
const LEVEL = { ternary: 1, or: 2, and: 3, relation: 4, add: 5, multiply: 6, unary: 7, primary: 8 }

const leaf = (text: string): Tree => ({ text: [text], args: [], level: LEVEL.primary })
/** `text` and `args` alternate: text[0] args[0] text[1] … */
const form = (level: number, text: string[], ...args: Tree[]): Tree => ({ text, args, level })

const binary = (level: number, operators: string[], left: fc.Arbitrary<Tree>, right = left) =>
    fc
        .tuple(left, fc.constantFrom(...operators), right)
        .map(([a, operator, b]) => form(level, ['', ` ${operator} `, ''], a, b))

/** Written with the parentheses the grammar asks for, or with a pair around every operand. */
function write(tree: Tree, every: boolean): string {
    return tree.args.reduce((out, arg, index) => {
        // A right operand of the same level keeps its pair, and so does any operand of a relation.
        const needed =
            arg.level < tree.level ||
            (arg.level === tree.level && (index > 0 || tree.level === LEVEL.relation)) ||
            // The condition of a ternary may not be another one.
            (tree.level === LEVEL.ternary && arg.level === LEVEL.ternary)
        const inner = write(arg, every)

        return `${out}${every || needed ? `(${inner})` : inner}${tree.text[index + 1]}`
    }, tree.text[0] as string)
}

const { int, bool, str, list } = fc.letrec<{ int: Tree; bool: Tree; str: Tree; list: Tree }>((tie) => ({
    int: fc.oneof(
        { depthSize: 'small', withCrossShrink: true },
        fc.constantFrom('0', '1', '2', '3', '7', 'int(release.i)', 'int(release.revision)').map(leaf),
        binary(LEVEL.add, ['+', '-'], tie('int')),
        binary(LEVEL.multiply, ['*', '/', '%'], tie('int')),
        tie('int').map((a) => form(LEVEL.unary, ['-', ''], a)),
        fc
            .tuple(tie('bool'), tie('int'), tie('int'))
            .map(([c, a, b]) => form(LEVEL.ternary, ['', ' ? ', ' : ', ''], c, a, b)),
        tie('list').map((a) => form(LEVEL.primary, ['size(', ')'], a))
    ),
    bool: fc.oneof(
        { depthSize: 'small', withCrossShrink: true },
        fc.constantFrom('true', 'false', 'release.flag').map(leaf),
        binary(LEVEL.relation, ['==', '!=', '<', '<=', '>', '>='], tie('int')),
        binary(LEVEL.relation, ['==', '!='], tie('bool')),
        binary(LEVEL.relation, ['==', '!='], tie('str')),
        binary(LEVEL.relation, ['in'], tie('int'), tie('list')),
        binary(LEVEL.and, ['&&'], tie('bool')),
        binary(LEVEL.or, ['||'], tie('bool')),
        tie('bool').map((a) => form(LEVEL.unary, ['!', ''], a)),
        fc
            .tuple(tie('list'), tie('int'), fc.constantFrom('all', 'exists', 'exists_one'))
            .map(([a, b, macro]) => form(LEVEL.primary, ['', `.${macro}(x, x > `, ')'], a, b))
    ),
    str: fc.oneof(
        { depthSize: 'small', withCrossShrink: true },
        fc.constantFrom('""', '"a"', '"🚀"', '"a\\"b"', '"a\\\\b"', "'\\n'", 'string(release.s)').map(leaf),
        binary(LEVEL.add, ['+'], tie('str')),
        fc
            .tuple(tie('bool'), tie('str'), tie('str'))
            .map(([c, a, b]) => form(LEVEL.ternary, ['', ' ? ', ' : ', ''], c, a, b))
    ),
    list: fc.oneof(
        { depthSize: 'small', withCrossShrink: true },
        fc.tuple(tie('int'), tie('int')).map(([a, b]) => form(LEVEL.primary, ['[', ', ', ']'], a, b)),
        binary(LEVEL.add, ['+'], tie('list')),
        fc
            .tuple(tie('list'), tie('int'))
            .map(([a, b]) => form(LEVEL.primary, ['', '.map(x, x + ', ')'], a, b))
    )
}))

const oracle = new Environment()
    .registerVariable('release', 'dyn')
    // The library has no pathsChanged(): this is what it is documented to answer (07 §3.6).
    .registerFunction('pathsChanged(string): bool', (glob: string) =>
        activation().release.changedPaths.some((path) => globMatches(path, glob))
    )

const plain = (value: unknown): unknown =>
    typeof value === 'bigint' ? Number(value) : Array.isArray(value) ? value.map(plain) : value

/** What the library makes of the source on its own: the same value, or no value at all. */
function library(source: string) {
    try {
        const compiled = oracle.parse(source)

        return compiled.check().valid ? { value: plain(compiled(activation())) } : { failed: true }
    } catch {
        return { failed: true }
    }
}

/** Refusals of Grant's own limits say nothing about what an expression means. */
const LIMITED = ['EXP-130', 'EXP-140', 'EXP-141', 'EXP-142']

function same(source: string) {
    const result = run(source)

    if (!LIMITED.includes(result.code ?? '')) {
        expect({ source, ...('value' in result ? result : { failed: true }) }).toEqual({
            source,
            ...library(source)
        })
    }
}

describe('nested expressions', () => {
    it('give what the library gives for the same source, however bracketed', {
        timeout: PROPERTY_TIMEOUT
    }, () => {
        let values = 0

        fc.assert(
            fc.property(fc.oneof(int, bool, str, list), (tree) => {
                const needed = write(tree, false)
                const every = write(tree, true)

                same(needed)
                same(every)

                const [a, b] = [run(needed), run(every)]

                if (!LIMITED.includes(a.code ?? '') && !LIMITED.includes(b.code ?? '')) {
                    expect('value' in b ? b.value : 'none').toEqual('value' in a ? a.value : 'none')
                    values += 'value' in a ? 1 : 0
                }
            }),
            { seed: SEED, numRuns: 1500 }
        )

        // The property says little if hardly any case has a value.
        expect(values).toBeGreaterThan(900)
    })

    it('stay the same around the renamed calls, however they are laid out', {
        timeout: PROPERTY_TIMEOUT
    }, () => {
        const gap = fc.constantFrom('', ' ', '\n', '\r\n\t', '// ) .matches(" 🚀\n', ' // join(\r\n ')
        const receiver = fc.constantFrom(
            'release.tag',
            '(release.tag)',
            '(("🚀" + release.tag) )',
            'release.s'
        )
        const pattern = fc.constantFrom('"^v"', '"3$"', '"🚀"', '"b$"', '"z"')
        const call = fc
            .tuple(receiver, pattern, gap, gap, gap, gap)
            .map(([on, p, a, b, c, d]) => `${on}${a}.${b}matches${c}(${d}${p})`)
        const joined = fc
            .tuple(gap, gap, gap, fc.constantFrom('', '","', 'release.s'))
            .map(([a, b, c, by]) => `release.list${a}.${b}join${c}(${by}) == "ab"`)

        const glob = fc.constantFrom('"apps/**"', '"zz/**"', '"**/*.ts"')
        const { changed } = fc.letrec<{ changed: string; argument: string }>((tie) => ({
            changed: fc
                .tuple(gap, gap, gap, tie('argument'))
                .map(([a, b, c, of]) => `pathsChanged${a}(${b}${of}${c})`),
            argument: fc.oneof(
                { depthSize: 'small', withCrossShrink: true },
                glob,
                fc.tuple(tie('changed'), glob, glob).map(([when, a, b]) => `${when} ? ${a} : ${b}`)
            )
        }))

        fc.assert(
            fc.property(
                fc.array(fc.oneof(call, joined, changed), { minLength: 1, maxLength: 4 }),
                gap,
                (calls, g) => {
                    same(calls.join(`${g} && ${g}`))
                    same(calls.join(`${g} || !${g}`))
                }
            ),
            { seed: SEED, numRuns: 500 }
        )
    })
})
