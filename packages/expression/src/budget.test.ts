// SPDX-License-Identifier: Apache-2.0
// What one evaluation may do (cel-library.ts): no expression of 2,000 characters may hold the server, or
// build a list beyond a fixed size, whatever the values at their largest are.

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { compileCel, evaluateCel } from './cel.ts'
import type { ContextId } from './contexts.ts'

const filled = (unit: string, length: number) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length)
const LONG = 65_536
/** A little over what a list may hold, once split into its characters. */
const TOO_MANY = filled('a', 10_001)

const paths = Array.from({ length: 1000 }, (_, i) => `apps/web/src/${filled('a', 80)}${i}`)
const facts = (tag: string, more: Record<string, unknown> = {}) => ({
    release: {
        tag,
        changedPaths: paths,
        changes: Array.from({ length: 250 }, (_, i) => ({ sha: `${i}`, message: filled('abc ', 2000) })),
        authors: Array.from({ length: 100 }, (_, i) => ({ login: `dev${i}` })),
        ...more
    },
    now: new Date(0)
})

const evaluate = (
    source: string,
    tag: string,
    context: ContextId = 'rule.when',
    more: Record<string, unknown> = {}
) => {
    const { program, issues } = compileCel(source, context)

    expect(issues.filter(({ severity }) => severity === 'error')).toEqual([])

    return evaluateCel(program as NonNullable<typeof program>, facts(tag, more))
}
const given = (source: string, more: Record<string, unknown> = {}) =>
    evaluate(source, filled('a', 10_000), 'rule.when', more)

const refused = (why: string) => ({
    error: { code: 'EXP-203', message: `Cost budget exceeded: ${why}` }
})
const WORK =
    'the expression does more work than one evaluation may; use fewer or simpler patterns, or go through a shorter list or text'
const SEARCH =
    'the searches go through more text than one evaluation may; search a shorter text, such as the first line, or write patterns that share a part as one, with |'
const LIST = 'a list would be longer than 10000 items; build a shorter one'
const TEXT = 'a string would be longer than 65536 characters; build a shorter one'
const NESTED = 'a value is nested more than 256 deep; use a flatter one'

const each = (body: string) => `release.tag.split("").all(c, ${body})`
const slow = 'now.getHours("Asia/Bangkok") >= 0 && now.getMinutes("Asia/Bangkok") >= 0'

/** For what is generated: so wide that only a hang breaks it, on any machine. */
const LONGEST_MS = 30_000
/** A needle that V8 looks for at every character once the mismatch lies past its last 250. */
const NEEDLE = `ab${filled('a', 8000)}`

describe('what one evaluation may do', () => {
    it.each([
        ['contains()', 'release.long.contains(release.needle)'],
        ['indexOf()', 'release.long.indexOf(release.needle) >= 0'],
        ['indexOf() from a place', 'release.long.indexOf(release.needle, 1) >= 0'],
        ['split()', 'size(release.long.split(release.needle)) > 1'],
        ['replace()', 'release.long.replace(release.needle, "") == ""']
    ])('charges %s for a long needle', (_, call) => {
        const out = given(each(`${call} || true`), { long: filled('a', LONG), needle: NEEDLE })

        expect(out).toMatchObject(refused(WORK))
    })

    it.each([
        ['semver(release.long).major > 0', 'EXP-401'],
        ['semverSatisfies("1.0.0", release.long)', 'EXP-402']
    ])('reads no part of a version past an int: %s', (source, code) => {
        const long = `${filled('9', 65_000)}.0.0`
        const out = given(source, { long })

        expect(out.error?.code).toBe(code)
        expect(out.error?.message.length).toBeLessThan(250)
    })

    it('compares numbers of any length in a prerelease', () => {
        const source = 'semverCompare(release.a, release.b) == -1 && semverCompare(release.b, release.a) == 1'

        expect(
            given(source, { a: `1.0.0-${filled('9', 30)}`, b: `1.0.0-1${filled('0', 30)}` })
        ).toMatchObject({ value: true })
    })

    it('cuts a long number out of a message', () => {
        const big = filled('9', 900)
        const out = given(`${big} * ${big} > 0`)

        expect(out.error?.code).toBe('EXP-206')
        expect(out.error?.message.length).toBeLessThan(250)
    })

    const deep = `{"a": ${'['.repeat(30_000)}${']'.repeat(30_000)}}`

    it.each([
        ['as it is', '[bytes(release.long).json()].all(j, j == j)'],
        ['behind ||', '[bytes(release.long).json()].all(j, j == j || true)']
    ])('refuses a value nested too deeply, %s', (_, source) => {
        expect(given(source, { long: deep })).toMatchObject(refused(NESTED))
    })

    it.each([
        ['weighed', '[release.deep] == [] || true'],
        ['compared', 'release.deep == release.deep || true'],
        ['given back', 'release.deep != null && release.deep == release.deep']
    ])('takes a stack that runs out for a limit, when a fact is %s', (_, source) => {
        let value: unknown = 'x'

        for (let level = 0; level < 100_000; level += 1) value = [value]

        const out = given(source, { deep: value })

        expect(out.error?.code).toBe('EXP-203')
    })

    it('splits no further than a limit asks', () => {
        const long = filled('a', LONG)
        expect(given(each('size(release.long.split("", 1)) == 1'), { long })).toMatchObject(refused(WORK))
    })

    it.each([
        '"abc".split("", 2) == ["a", "bc"]',
        '"a😀b".split("") == ["a", "😀", "b"]',
        '"a,b,c".split(",", 2) == ["a", "b,c"]',
        '"a,b,c".split(",", 0) == []',
        '"a,b,c".split(",", -1) == ["a", "b", "c"]',
        '"a,b,c".split(",", 5) == ["a", "b", "c"]',
        '",a,".split(",") == ["", "a", ""]',
        '"".split("") == []',
        '"".split(",") == [""]',
        '"abab".split("ab") == ["", "", ""]'
    ])('splits as before: %s', (source) => {
        expect(given(source)).toMatchObject({ value: true })
    })

    it.each([
        ['bytes()', 'bytes(release.long)'],
        ['+', 'release.long + "x"'],
        ['substring()', 'release.long.substring(1)'],
        ['trim()', 'release.long.trim()']
    ])('charges for the length of what %s makes', (_, call) => {
        const items = `[${Array(20).fill('0').join(', ')}]`
        const source = `${items}.map(c, ${items}.map(d, ${call})).size() > 0`

        expect(given(source, { long: filled('é', 65_000) })).toMatchObject(refused(WORK))
    })

    it.each([
        ['at the top', 'size(bytes(release.long).json()) > 0', `[${filled('1,', 40_000)}1]`],
        ['within a map', 'size(bytes(release.long).json().a) > 0', `{"a": [${filled('1,', 40_000)}1]}`],
        [
            'as keys',
            'size(bytes(release.long).json()) > 0',
            `{${Array.from({ length: 10_001 }, (_, i) => `"${String.fromCharCode(0x4e00 + i)}":1`).join()}}`
        ]
    ])('holds what json() reads to the length of a list, %s', (_, source, long) => {
        expect(given(source, { long })).toMatchObject(refused(LIST))
    })

    it('holds what json() reads to the length of a list where it is the whole expression', () => {
        const long = `{"a": [${filled('1,', 40_000)}1]}`
        const out = evaluate('bytes(release.long).json()', 'v1', 'input.default', { long })

        expect(out).toMatchObject(refused(LIST))
    })

    it('charges a key looked for in a map, not the map', () => {
        const fields = Object.fromEntries(
            Array.from({ length: 1000 }, (_, i) => [`k${i}`, filled('v', 1000)])
        )

        expect(given('release.changedPaths.all(p, !(p in release.fields))', { fields })).toMatchObject({
            value: true
        })
    })

    it('answers false for a glob it cannot read when no path changed', () => {
        expect(given('pathsChanged(release.tag + "[")', { changedPaths: [] })).toMatchObject({ value: false })
    })

    it.each([
        ['as it is', each(slow)],
        ['behind ||', `${each(slow)} || true`],
        ['beside ||', `true && (${each(slow)} || release.tag != "")`],
        ['behind a false side', `${each(slow)} && false`],
        ['in exists(), where another item would answer', `release.tag.split("").exists(c, ${slow} && false)`],
        ['in all() over two, with the second quick', `[1, 2].exists(x, x == 2 || ${each(slow)})`],
        ['in ?:', `(${each(slow)}) ? true : true`],
        ['in has() of a list that was made', `[{"a": ${each(slow)}}].exists(m, has(m.a)) || true`]
    ])('refuses what takes too long, %s', (_, source) => {
        expect(evaluate(source, filled('a', 10_000))).toMatchObject(refused(WORK))
    })

    it.each([
        ['split()', 'size(release.tag.split("")) > 0', TOO_MANY, LIST],
        ['split(), behind ||', 'size(release.tag.split("")) > 0 || true', TOO_MANY, LIST],
        [
            '+ of two lists',
            'size(release.tag.split("") + release.tag.split("")) > 0',
            filled('a', 5001),
            LIST
        ],
        ['+ of two texts', '(release.tag + release.tag).size() > 0 || true', filled('a', LONG), TEXT],
        ['replace(), behind ||', 'release.tag.replace("a", "aa") != "" || true', filled('a', LONG), TEXT],
        ['join(), behind ||', '[release.tag, release.tag].join("") != "" || true', filled('a', LONG), TEXT]
    ])('refuses what %s would make too long', (_, source, tag, why) => {
        expect(evaluate(source, tag)).toMatchObject(refused(why))
    })

    // Macros may be nested in their receivers to any depth, each doubling what the one inside it made.
    const BYTES = 'a bytes value would be longer than 262144 bytes; build a shorter one'
    const doubled = (seed: string, levels: number, then = '') =>
        Array.from({ length: levels }).reduce<string>((inner) => `[${inner}].map(a, a + a)${then}[0]`, seed)

    it.each([
        ['a list', '[1]', '', LIST],
        ['a list, through filter()', '[1]', '.filter(b, true)', LIST],
        ['a list, through map()', '[1]', '.map(b, b)', LIST],
        ['a text', '"ab"', '', TEXT],
        ['a text, through filter()', '"ab"', '.filter(b, true)', TEXT],
        ['bytes', 'bytes("ab")', '', BYTES],
        ['bytes, through map()', 'bytes("ab")', '.map(b, b)', BYTES]
    ])('stops %s that doubles at each level, early', (_, seed, then, why) => {
        for (const levels of [20, 30]) {
            const source = `size(${doubled(seed, levels, then)}) > 0`

            expect(source.length).toBeLessThanOrEqual(2000)

            expect(evaluate(source, 'v1')).toMatchObject(refused(why))
        }
    })

    it('counts what a list holds each time it holds it', () => {
        const fifty = (item: string) => `[${Array(50).fill(item).join(', ')}]`
        const source = `[1].map(a, ${fifty('release.changedPaths')}).map(b, ${fifty('b')}) == []`

        expect(evaluate(source, 'v1')).toMatchObject(refused(WORK))
    })

    it('counts what it gives back', () => {
        const fifty = (item: string) => `[${Array(50).fill(item).join(', ')}]`
        const source = `[1].map(a, ${fifty('release.changedPaths')}).map(b, ${fifty('b')})`

        expect(evaluate(source, 'v1', 'input.default')).toMatchObject(refused(WORK))
    })

    it('counts a failure as much more than a step', () => {
        const fails = Array(10).fill('int(c) > 0').join(' || ')

        expect(evaluate(each(`${fails} || true`), filled('a', 10_000))).toMatchObject(refused(WORK))
    })

    it('charges a search for the size of its pattern and of the text', () => {
        const wide = `${'.{1000}'.repeat(8)}z`

        expect(evaluate(`release.tag.matches("${wide}") || true`, filled('a', LONG))).toMatchObject(
            refused(SEARCH)
        )
    })

    // Folding the case of wide ranges takes RE2 tens of milliseconds to compile, for a small program.
    const SLOW_TO_COMPILE = `(?i)${'[B-\\\\x{1E942}]'.repeat(30)}`

    it.each([
        ['another pattern for each item', `p.matches("${SLOW_TO_COMPILE}" + p)`],
        ['one that does not compile, at each item', `p.matches("${SLOW_TO_COMPILE}(" + "")`]
    ])('charges for compiling %s, before it is compiled', (_, body) => {
        expect(evaluate(`release.changedPaths.all(p, ${body} || true)`, 'v1')).toMatchObject(refused(SEARCH))
    })

    it('charges once for a pattern that every item is searched with', () => {
        const source = 'release.changedPaths.all(p, !p.matches(release.tag))'

        expect(evaluate(source, '(?i)^vendor/')).toMatchObject({ value: true })
    })

    it('charges a search backwards for what is looked for', () => {
        const half = filled('a', LONG / 2)

        expect(evaluate('release.tag.lastIndexOf(release.tag + "b") < 0', half)).toMatchObject(refused(WORK))
    })

    it.each([
        ['a list at its longest', each('c == "a"'), filled('a', 10_000)],
        ['a text at its longest', 'release.tag + "" != "" && release.tag.size() > 0', filled('a', LONG)],
        ['a glob over every path', 'pathsChanged("**/*.sql") || pathsChanged("apps/**")', 'v1'],
        ['a search of every message', 'release.changes.all(c, c.message.matches("^abc"))', 'v1'],
        ['a path looked for among all', 'release.changedPaths.all(p, p in release.changedPaths)', 'v1'],
        [
            'nine globs over every path',
            `!(${['api', 'web', 'jobs', 'auth', 'docs', 'mail', 'cli', 'db', 'ui']
                .map((name) => `pathsChanged("services/${name}-gateway/**/*.test.ts")`)
                .join(' || ')})`,
            'v1'
        ]
    ])('gives an answer for %s', (_, source, tag) => {
        expect(evaluate(source, tag)).toMatchObject({ value: true })
    })

    it('gives each evaluation the whole budget', () => {
        expect(evaluate(each(slow), filled('a', 10_000))).toMatchObject(refused(WORK))
        expect(evaluate(each(slow), filled('a', 4000))).toMatchObject({ value: true })
        expect(evaluate(each(slow), filled('a', 4000))).toMatchObject({ value: true })
    })
})

const LIST_EXPRESSIONS = [
    'release.changedPaths',
    'release.changes',
    'release.authors',
    'release.tag.split("")',
    'release.tag.split("a")',
    '(release.changedPaths + release.changedPaths)',
    '[1, 2, 3]'
]
const TEXT_EXPRESSIONS = [
    'release.tag',
    'c',
    '(release.tag + release.tag)',
    'release.tag.replace("a", "")',
    'release.tag.lowerAscii()',
    'release.tag.substring(1)',
    'string(bytes(release.tag))',
    'release.changedPaths.join(",")'
]

const list = fc.constantFrom(...LIST_EXPRESSIONS)
const text = fc.constantFrom(...TEXT_EXPRESSIONS)
const ofText = fc.constantFrom<(t: string, u: string) => string>(
    (t, u) => `${t}.contains(${u})`,
    (t, u) => `${t} == ${u}`,
    (t, u) => `${t}.lastIndexOf(${u}) >= 0`,
    (t, u) => `size(${t}.split(${u})) > 0`,
    (t) => `${t}.matches("a.{100}z")`,
    (t, u) => `${t}.matches(${u})`,
    (t) => `${t}.glob("**a**a**z")`,
    (t) => `semverSatisfies("1.0.0", ${t})`,
    (t) => `duration(${t}) > duration("1h")`,
    (t) => `int(${t}) > 0`,
    (t) => `${t}.size() > 0`,
    (t) => `${t}.missing == 1`,
    () => 'now.getHours("Asia/Bangkok") > 1',
    () => 'timeOfDay(now, "UTC") > "1"',
    () => 'pathsChanged("**a**a*z")'
)
const predicate = fc.oneof(
    fc.tuple(ofText, text, text).map(([made, t, u]) => made(t, u)),
    fc.tuple(list, list).map(([a, b]) => `[${a}, ${a}, ${a}] == [${b}]`),
    fc.tuple(text, list).map(([t, items]) => `${t} in ${items}`)
)
const body = fc
    .tuple(fc.array(predicate, { minLength: 1, maxLength: 6 }), fc.constantFrom(' && ', ' || '))
    .map(([parts, join]) => parts.join(join))
const condition = fc.oneof(
    fc
        .tuple(list, fc.constantFrom('all', 'exists', 'exists_one'), body)
        .map(([over, name, inside]) => `${over}.${name}(c, ${inside})`),
    fc.tuple(list, list).map(([over, made]) => `${over}.map(c, ${made}).size() > 0`),
    fc.tuple(list, text).map(([over, made]) => `${over}.map(c, ${made}).join("") != ""`),
    fc.array(predicate, { minLength: 1, maxLength: 20 }).map((parts) => `[1].all(c, ${parts.join(' || ')})`)
)

describe('any condition over the largest values', () => {
    it('is answered or refused, and never hangs', () => {
        const values = [filled('a', LONG), filled('a', 10_000), filled('1ns', LONG - (LONG % 3))]

        fc.assert(
            fc.property(condition, fc.constantFrom(...values), (source, tag) => {
                const { program } = compileCel(source.slice(0, 2000), 'rule.when')

                // What is not published cannot hold anybody.
                fc.pre(program !== undefined)

                const { ms } = evaluateCel(program as NonNullable<typeof program>, facts(tag))

                expect(ms).toBeLessThan(LONGEST_MS)
            }),
            { numRuns: 200, seed: 7 }
        )
    }, 180_000)
})

/** The longest list and the longest text anywhere in `value`. */
function longest(value: unknown): { list: number; text: number } {
    if (typeof value === 'string') return { list: 0, text: value.length }
    if (!Array.isArray(value)) return { list: 0, text: 0 }

    return value
        .map(longest)
        .reduce((most, of) => ({ list: Math.max(most.list, of.list), text: Math.max(most.text, of.text) }), {
            list: value.length,
            text: 0
        })
}

const { made } = fc.letrec<{ made: string; more: string; text: string }>((tie) => ({
    made: fc.oneof(
        { depthSize: 'small', withCrossShrink: true },
        list,
        fc.tuple(tie('made'), tie('made')).map(([a, b]) => `(${a} + ${b})`),
        fc.tuple(tie('made'), tie('text')).map(([over, item]) => `${over}.map(c, ${item})`),
        tie('made').map((of) => `[${of}].map(a, a + a)[0]`),
        tie('more')
    ),
    more: tie('text').map((of) => `${of}.split("")`),
    text: fc.oneof(
        { depthSize: 'small', withCrossShrink: true },
        fc.constant('release.tag'),
        fc.tuple(tie('text'), tie('text')).map(([a, b]) => `(${a} + ${b})`),
        tie('text').map((of) => `${of}.replace("a", "aa")`),
        tie('made').map((of) => `${of}.join("")`)
    )
}))

describe('anything a condition builds', () => {
    it('is no longer than a list or a text may be', () => {
        const tags = [filled('a', LONG), filled('a', 4000), 'aaaa']

        fc.assert(
            fc.property(made, fc.constantFrom(...tags), (source, tag) => {
                const { program } = compileCel(source.slice(0, 2000), 'input.default')

                fc.pre(program !== undefined)

                const { value, ms } = evaluateCel(program as NonNullable<typeof program>, facts(tag))

                expect(ms).toBeLessThan(LONGEST_MS)
                expect(longest(value).list).toBeLessThanOrEqual(10_000)
                expect(longest(value).text).toBeLessThanOrEqual(LONG)
            }),
            { numRuns: 200, seed: 7 }
        )
    }, 180_000)
})
