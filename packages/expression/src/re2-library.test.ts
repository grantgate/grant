// SPDX-License-Identifier: Apache-2.0
// What re2-library.ts takes for granted about re2js, and that patterns are read as RE2 reads them.

import fc from 'fast-check'
import { RE2JS } from 're2js'
import { describe, expect, it } from 'vitest'
import { compileCel, evaluateCel } from './cel.ts'
import { spent } from './cel-library.ts'
import { globToRe2, re2Find, re2FullMatch, re2GroupNames, re2Groups, re2Matches } from './functions.ts'
import { checkPattern, programBound, programSize, searched } from './re2-library.ts'

type Inside = { re2Input: { onepass: unknown; machinePool: unknown[]; lazyDFA: unknown } }
const inside = (compiled: RE2JS) => (compiled as unknown as Inside).re2Input
/** The compiled pattern itself, which nothing but a test sees. */
const compiledOf = (source: string) => searched('', source, (matcher) => matcher.pattern())

const SETTINGS = { numRuns: 400, seed: 20_261_226 }

/** Parts of a pattern in any order, which is mostly not a valid one. */
const PARTS = [
    'a b . | | ( ) ( ) * + ? { } [ ] ^ $ : - / p L x \\ (?i) (?m) (?-i) (?: (?P<name> (?<other>',
    '{2} {0,3} {3,} {40} {01} \\Q \\E \\pL \\p{Lu} \\PN \\x{41} \\101 \\d \\. \\( \\[ \\b \\A \\z',
    '[a-c] [^/] []a] [[:alpha:]] [({|] ก -[: :] :a:] [+-'
].flatMap((line) => line.split(' '))
const soup = fc.array(fc.constantFrom(...PARTS), { maxLength: 10 }).map((parts) => parts.join(''))

/** A choice of each kind of atom that one character or class of a pattern can be. */
const ATOMS = [
    ['a', 'b', 'A', 'k', 's', 'é', 'ก', '😀', ' ', '-', '/', '}', ']', ',', '{', '{01}', '{,2}'],
    ['\\.', '\\\\', '\\[', '\\]', '\\{', '\\}', '\\(', '\\)', '\\|', '\\*', '\\$', '\\^', '\\-', '\\_'],
    ['\\n', '\\t', '\\r', '\\f', '\\v', '\\a', '\\x41', '\\x{41}', '\\x{430}', '\\x{1F600}', '\\101', '\\07'],
    ['\\0', '\\d', '\\D', '\\w', '\\W', '\\s', '\\S'],
    ['\\pL', '\\p{Lu}', '\\p{Greek}', '\\PN', '\\P{^Greek}', '[\\pL\\d]', '[^\\PN]', '[\\p{Cyrillic}a]'],
    ['.', '[ab]', '[^ab]', '[a-z]', '[\\x{430}-\\x{44F}]', '[]a]', '[^]a]', '[[:alpha:]]', '[[:^digit:]x]'],
    ['[\\]\\[]', '[\\\\p]', '[|({*+?]', '[{2}]', '\\Qa|b\\E', '\\Qx*\\E', '\\Q\\\\pL\\E', '\\Q{2}(\\E'],
    // Ranges with an odd end, after which the class goes on: `[` is one, and starts no named class there.
    ['[+-[:a:]', '[+-[]', '[^ -[:alpha:]', '[]-a]', '[^]-a]', '[a-]', '[--0]', '[[-a]', '[+-\\]]'],
    ['[\\x{20}-[:x]', '[[:alpha:]-[]', '[(-[{2}]']
]
const REPEATS = '* + ? *? +? ?? {0} {1} {2} {0,2} {1,3} {2,} {0,} {3}? {40}'.split(' ')
const UNREPEATED = ['^', '$', '\\A', '\\z', '\\b', '\\B', '(?i)', '(?m)', '(?s)', '(?U)', '(?-i)', '\\Q\\E']
const OPENINGS = ['(', '(?:', '(?i:', '(?s-i:', '(?P<first>', '(?<second>']

/**
 * Patterns by the grammar of RE2. `apart` begins each alternative of a group with a letter of its own, and
 * leaves out what matches nothing: RE2 then shares nothing between them, and drops none.
 */
const written = (apart: boolean, depth: number) => {
    const atom = fc.oneof(...ATOMS.map((each) => fc.constantFrom(...each)))
    const repeated = (of: fc.Arbitrary<string>) =>
        fc
            .tuple(of, fc.option(fc.constantFrom(...REPEATS), { freq: 2 }))
            .map(([what, by]) => what + (by ?? ''))
    const within = (levels: number): fc.Arbitrary<string> => {
        const piece = fc.oneof(
            { arbitrary: repeated(atom), weight: 6 },
            { arbitrary: fc.constantFrom(...UNREPEATED), weight: 2 },
            ...(apart ? [] : [{ arbitrary: fc.constantFrom('[^\\s\\S]'), weight: 1 }]),
            ...(levels
                ? [
                      {
                          arbitrary: repeated(
                              fc
                                  .tuple(fc.constantFrom(...OPENINGS), within(levels - 1))
                                  .map(([open, inner]) => `${open}${inner})`)
                          ),
                          weight: 2
                      }
                  ]
                : [])
        )
        const branch = fc.array(piece, { maxLength: 4 }).map((pieces) => pieces.join(''))

        return fc
            .array(branch, { minLength: 1, maxLength: 4 })
            .map((branches) => branches.map((each, i) => (apart ? `${'qrtu'[i]}${each}` : each)).join('|'))
    }

    return within(depth)
}

/** What `\Q` begins and nothing ends, which is quoted to the end of the pattern. */
const open = fc.option(fc.constantFrom('\\', '\\Q', '\\Qab', '\\Qa)(', '\\Q\\', '\\Qx*'), { freq: 8 })
const anyPattern = fc.oneof(
    soup,
    fc.tuple(written(false, 2), open).map(([all, end]) => all + (end ?? ''))
)

const subject = fc.string({
    unit: fc.constantFrom('a', 'b', 'A', '1', '.', '(', '/', ' ', '\n', 'ก', 'é', '{', '😀', 'а', '\\', 'q'),
    maxLength: 12
})

/** The compiled pattern, or undefined where RE2 refuses it. */
const plain = (source: string) => {
    try {
        return RE2JS.compile(source)
    } catch {
        return undefined
    }
}

/** That `source` is counted, searched and matched as `own`, which is RE2's reading of it as written. */
function expectAsRe2(source: string, own: RE2JS, values: string[]): void {
    expect(programBound(source)).toBeGreaterThanOrEqual(own.programSize())
    // By one, where all the pattern comes to is nothing.
    expect(Math.abs(programSize(source) - own.programSize())).toBeLessThanOrEqual(1)
    expect(re2GroupNames(source)).toEqual(Object.keys(own.namedGroups()))
    // No second form is built of any pattern.
    expect(inside(compiledOf(source)).onepass).toBeNull()

    for (const value of values) {
        expect(re2Matches(value, source)).toBe(own.matcher(value).find())
        expect(re2FullMatch(value, source)).toBe(own.matcher(value).matches())
        expect(compiledOf(source).split(value)).toEqual(own.split(value))
        expect(compiledOf(source).matcher(value).replaceAll('_')).toBe(own.matcher(value).replaceAll('_'))

        for (const from of [0, 1]) {
            const matcher = own.matcher(value)
            const found = from <= value.length && matcher.find(from)
            const group = (_: unknown, index: number) => matcher.group(index) ?? ''
            const all = () => Array.from({ length: matcher.groupCount() + 1 }, group)
            const whole = found ? { groups: all(), start: matcher.start(), end: matcher.end() } : undefined

            expect(re2Find(value, source, from)).toEqual(whole)
        }

        const matcher = own.matcher(value)
        const found = matcher.find()
        const named = Object.keys(own.namedGroups()).map((name) => [name, found ? matcher.group(name) : null])
        const taken = Object.fromEntries(named.filter(([, group]) => group !== null))

        expect(re2Groups(value, source)).toEqual(found ? taken : undefined)
    }
}

describe('patterns', () => {
    it('are refused, counted and matched as RE2 itself reads them', () => {
        fc.assert(
            fc.property(anyPattern, fc.array(subject, { minLength: 1, maxLength: 4 }), (source, subjects) => {
                fc.pre(source.length <= 512)

                const own = plain(source)

                if (!own) {
                    expect(() => checkPattern(source)).toThrow(/valid RE2 regex|too large/)

                    return
                }

                expectAsRe2(source, own, subjects)
            }),
            SETTINGS
        )
    })

    it('are counted from their text as at most three times what they compile to', () => {
        fc.assert(
            fc.property(written(true, 2), (source) => {
                fc.pre(source.length <= 512)

                const own = plain(source)

                if (!own) return

                expect(programBound(source)).toBeGreaterThanOrEqual(own.programSize())
                expect(programBound(source)).toBeLessThanOrEqual(3 * own.programSize() + 10)
            }),
            { ...SETTINGS, numRuns: 3000 }
        )
    })

    it.each([
        '(?:\\x{430}|\\x{431}){0,255}',
        'a{1000}'.repeat(50),
        '(?:\\Qa\\E|\\101|\\d|[[:alpha:]]){1000}',
        'x\\{1000}',
        '\\\\{1000}',
        '😀{1000}',
        '((a{10}){10}){10}',
        '(?:(x)(y)){500}',
        '(?:()()()){1000}',
        '[a-z](?i){1000}',
        '(?:a{1000})\\Q\\E{1}',
        '(?:[+-[:a:]x]){100}'
    ])('counts %s as what it compiles to', (source) => {
        expect(programBound(source)).toBe(RE2JS.compile(source).programSize())
        expect(() => checkPattern(source)).not.toThrow()
    })

    it.each(['(?:ab){1000,}', '(?:a|bc|d){0,1000}', '(?:a*){1000}', '(?:){1000}', '\\p{Greek}{1000}'])(
        'counts no fewer for %s',
        (source) => {
            expect(programBound(source)).toBeGreaterThanOrEqual(RE2JS.compile(source).programSize())
        }
    )

    it.each(['[a-z]{400}a|[a-z]{400}b|^\\pL+$', '(?:x|y)^\\p{Greek}|z', '^\\pL{900}|[^\\s\\S]'])(
        'keeps what %s shares between its alternatives',
        (source) => {
            expect(programSize(source)).toBe(RE2JS.compile(source).programSize())
        }
    )

    // Two end in what a `\E` put after them would turn into a backslash and an E. The last closes a group that
    // is not there, after a class.
    it.each(['\\Q\\E*^a', '{2}^a', '^a)(', 'a)(^', '^a\\E', '\\Aa\\', '^\\', '[+-[:a:])(?:^]'])(
        'refuses %s, as RE2 does',
        (source) => {
            expect(plain(source)).toBeUndefined()
            expect(() => checkPattern(source)).toThrow('is not a valid RE2 regex')
        }
    )

    it.each([
        ['^\\pL+$', 'é'],
        ['\\A\\p{Greek}+$', 'α'],
        // Where the first alternative matches nothing, and RE2 drops it.
        ['[^\\s\\S]x|^\\pL$', 'é'],
        ['(?i)^(\\PL|b)c$', '1C'],
        ['^v\\d+$', 'v1'],
        ['\\A[a-z]+$', 'a'],
        [globToRe2('apps/web/**'), 'apps/web/a']
    ])('has no second form of %s, which would hold its classes over again', (source, value) => {
        expect(re2Matches(value, source)).toBe(true)
        expect(inside(compiledOf(source)).onepass).toBeNull()
        // Which re2js builds of the pattern as written, so that this says something.
        expect(inside(RE2JS.compile(source)).onepass).not.toBeNull()
    })

    // Where `^` writes no start of the text, the group is put around the pattern for nothing; and a `\Q` that
    // nothing ends quotes what is put after it.
    const WRAPPED_OR_NOT =
        '[^/]+/(a) \\Qa|\\pL (a)[\\^b]+(?P<n>1*) \\Qa^\\E|(b) \\^(a|b) ^(a)\\Qb)( (?P<n>^a)\\Q$ (a)\\Q^( ^\\pL+\\Qa)( \\[^a|(b) ^[+-[:a:]\\Q]'

    it.each(WRAPPED_OR_NOT.split(' '))('reads %s the same, wrapped or not', (source) => {
        const values = ['', 'a', 'x/a', 'a^^1', 'a^', '^b', 'ab)(', 'a$', 'ab)(\\E', 'xab)(', 'éa)(', 'a^(']

        expectAsRe2(source, RE2JS.compile(source), values)
    })

    it('lets go of what a search of a pattern with groups took', () => {
        // Long enough to go past the search that keeps nothing.
        const source = `(?P<name>a)${'(b?)'.repeat(20)}c{600}`
        const value = `a${'c'.repeat(600)}`

        for (const search of [re2Matches, re2FullMatch, re2Find, re2Groups]) {
            expect(search(value, source)).toBeTruthy()
            expect(inside(compiledOf(source)).machinePool).toHaveLength(0)
            expect(inside(compiledOf(source)).lazyDFA).toBeNull()
        }
    })

    it('keeps what a search of one without groups took, which the next search uses', () => {
        const value = `${'a'.repeat(100_000)}b`

        expect(re2Matches(value, 'a+b')).toBe(true)
        expect(inside(compiledOf('a+b')).machinePool).toHaveLength(1)
        expect(inside(compiledOf('a+b')).lazyDFA).toBeNull()
    })
})

/** A condition that searches an empty tag with the pattern `source`. */
function matching(source: string) {
    const { program } = compileCel('release.tag.matches(release.pattern)', 'rule.when')
    const facts = { release: { tag: '', pattern: source }, now: new Date(0) }

    return evaluateCel(program as NonNullable<typeof program>, facts)
}

/** What that spends, of a pattern not compiled before it. */
function cost(source: string): number {
    matching(source)

    return spent
}

describe('a pattern too large for any hand', () => {
    const large = 'a{0,1000}'.repeat(56)

    it('is refused before it is compiled, with what to do, as one that was taken before', () => {
        // The regex of a tag pattern comes here too, where there is no size().
        expect(() => checkPattern(large)).toThrowError(
            expect.objectContaining({
                code: 'EXP-130',
                // Counted from the text, which takes nothing off what alternatives share: not what it comes to.
                message: expect.stringMatching(/counts as more than 100,000 steps.*use smaller counts$/),
                wasAllowed: true,
                words: { id: 'EXP-130.too_large' }
            })
        )

        const advice = expect.objectContaining({
            code: 'EXP-130',
            message: expect.stringContaining('use smaller counts, or check the length with size()'),
            words: { id: 'EXP-130.too_large_condition' }
        })

        expect(compileCel(`release.tag.matches("${large}")`, 'rule.when').issues).toEqual([advice])

        expect(matching(large).error).toEqual(advice)
    })

    // The class ends at its first `]`: what is after it is in the group that is repeated.
    it('is counted with all that follows a class with an odd end', () => {
        const source = `(?:[+-[:a:]${'x'.repeat(490)}]){1000}`

        expect(programBound(source)).toBeGreaterThan(400_000)
        expect(() => checkPattern(source)).toThrow('use smaller counts')
    })

    // The group put around one that starts with `^` is not counted against it.
    it.each(['^', 'b'])('is not one of 100,000 steps after %s, and is one of 100,001', (start) => {
        const steps = (more: number) => `${start}(?:${'a'.repeat(99)}){1000}c{${more}}`

        expect(programSize(steps(997))).toBe(100_000)
        expect(() => checkPattern(steps(998))).toThrow('use smaller counts')
    })

    it.each(['a{1000}'.repeat(73), '^[a-z0-9-]{1,255}(\\.[a-z0-9-]{1,63}){0,5}$', '(?:\\d{1,3}\\.){3}\\d'])(
        'is not one of %s',
        (source) => {
            expect(() => checkPattern(source)).not.toThrow()
        }
    )

    // Read by RE2 before anything is written out, however large the text says that it would be.
    it.each([
        // A thousand of two hundred: a count in a count may come to no more than a thousand.
        '^([a-z]{1,200}){1,1000}$',
        `${large})))`,
        `(?:${'a{0,1000}'.repeat(55)}`,
        `((?:${'a{0,1000}'.repeat(55)}`,
        `${large}[z-a]`,
        `${large}\\`,
        `^(?:\\Q)${large}`.slice(0, 512)
    ])('is refused as RE2 would, and was never taken, if it is not one: %s', (source) => {
        expect(() => checkPattern(source)).toThrow('is not a valid RE2 regex')
        expect(compileCel(`release.tag.matches(${JSON.stringify(source)})`, 'rule.when').issues).toEqual([
            expect.not.objectContaining({ wasAllowed: true })
        ])
    })

    it('is not turned into a refusal for the budget when a condition comes to it', () => {
        // Some 500,000 instructions, which would cost more than a whole evaluation may do.
        expect(matching(`(?:${'a'.repeat(500)}){1000}`).error).toMatchObject({ code: 'EXP-130' })
    })

    it('is charged for what its repetitions write out', () => {
        // 45,000 instructions written out from 315 characters, against 315 from as many.
        expect(cost('b{1000}'.repeat(45)) - cost('bbbbbbb'.repeat(45))).toBeGreaterThan(400_000)
    })

    // Folding case, RE2 goes through every character of a wide range, each of up to three times it reads one.
    it('is charged for a wide range that it folds, and not for one as written', () => {
        expect(cost('(?i)[a-๙]') - cost('(?i)[a-z]')).toBeGreaterThan(39_000)
        expect(cost('(?i)[a-\\x{E59}]') - cost('(?i)[abcdefghi]')).toBeGreaterThan(39_000)
        expect(cost('[a-๙]')).toBeLessThan(cost('[a-z]') + 100)
    })

    // The slowest to compile takes about 70 ms, some 1,300 units a character.
    it('is charged more for each character of a long one', () => {
        expect(cost('a?'.repeat(255))).toBeGreaterThan(650_000)
    })
})

describe('what is said of a pattern RE2 refuses', () => {
    it.each([
        ['(?P<a>x)(?P<a>y)', 'duplicate capture group name `a`'],
        ['a\\Z', 'invalid escape sequence `\\Z`'],
        ['*a', 'missing argument to repetition operator `*`'],
        ['a{1001}', 'invalid repeat count `{1001}`'],
        ['a\\', 'trailing backslash at end of expression'],
        // What it points at is the whole pattern, which the message already has.
        ['(a', 'missing closing )'],
        // Read behind an empty alternative, which is not named.
        ['^a)(', 'unexpected )'],
        ['[^a^', 'missing closing ]'],
        ['\\pL*+', 'invalid nested repetition operator `*+`']
    ])('is why: %s', (source, reason) => {
        expect(() => checkPattern(source)).toThrowError(
            expect.objectContaining({
                code: 'EXP-130',
                reason,
                message: `\`${source}\` is not a valid RE2 regex: ${reason}`
            })
        )
    })

    it('is one short line of whole characters, however much it points at', () => {
        const source = `a[xx${'😀\n'.repeat(120)}`
        const reason = expect.stringMatching(/^missing closing \] `\[xx[😀 ]{46}…`$/u)
        const message = expect.stringContaining('is not a valid RE2 regex: missing closing ]')

        expect(() => checkPattern(source)).toThrowError(expect.objectContaining({ reason }))
        // A condition cuts a long message in the middle, which leaves what was refused.
        expect(compileCel(`release.tag.matches(${JSON.stringify(source)})`, 'rule.when').issues).toEqual([
            expect.objectContaining({ message })
        ])
    })
})
