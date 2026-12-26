// SPDX-License-Identifier: Apache-2.0
// What the budget is calibrated against: the conditions people write have to pass with room to spare, and
// every function a condition can call has to be held by it with the worst that can be given to it.

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { celDefinitions, compileCel, evaluateCel } from './cel.ts'
import { BUDGET, spent } from './cel-library.ts'
import { globMatches, globToRe2, re2FullMatch, re2Matches } from './functions.ts'
import { checkPattern, isKept } from './re2-library.ts'

const filled = (unit: string, length: number) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length)
const LONG = 65_536

const evaluate = (source: string, release: Record<string, unknown>) => {
    const { program, issues } = compileCel(source, 'rule.when')

    expect(issues.filter(({ severity }) => severity === 'error')).toEqual([])

    return evaluateCel(program as NonNullable<typeof program>, { release, now: new Date(0) })
}

const paths = Array.from({ length: 1000 }, (_, i) => `apps/web/src/${filled('a', 77)}${10_000 + i}`)
const release = (message: number) => ({
    changedPaths: paths,
    changes: Array.from({ length: 250 }, (_, i) => ({
        message: filled(`fix(api): handle case ${i}.\nWhat changed, and why it did. `, message)
    }))
})

const CONVENTIONAL = [
    '^(feat|fix|docs|chore|refactor|perf|test|build|ci|style|revert)(\\\\([^)]*\\\\))?!?: .+',
    '^(feat|fix|docs|chore)(\\\\(.+\\\\))?!?: ',
    '^(build|ci|chore|fix|feat)(\\\\([a-z0-9-]+\\\\))?: .{1,72}',
    '^(\\\\w+)(\\\\([\\\\w\\\\s/.-]+\\\\))?!?:\\\\s.+',
    '(?i)^(feat|fix|perf|refactor)(\\\\(api\\\\))?!?: \\\\S'
]
const everyChange = (body: string) => `release.changes.all(c, ${body})`
const matches = (pattern: string) => `c.message.matches("${pattern}")`
const globs = (names: string[], glob: (name: string) => string) =>
    names.map((name) => `pathsChanged("${glob(name)}")`).join(' || ')

const SERVICES = ['payments', 'billing', 'orders', 'ledger', 'invoices', 'refunds', 'payouts']
const MIGRATIONS = globs(SERVICES, (s) => `services/${s}-gateway/src/main/resources/db/migration/**/*.sql`)
/** Every path starts as these do and none ends them: RE2 looks at each path for each. */
const ANYWHERE = globs(
    ['migrations', 'db', 'sql', 'schema', 'billing', 'auth', 'infra', 'terraform', 'helm'],
    (name) => `apps/**/${name}/**`
)

describe('ordinary conditions on a large release', () => {
    it.each([
        ['five conventional-commit patterns', everyChange(CONVENTIONAL.map(matches).join(' && '))],
        [
            'five of them, each over all changes, and two globs',
            `${CONVENTIONAL.map((pattern) => everyChange(matches(pattern))).join(' && ')} && !(pathsChanged("**/*.sql") || pathsChanged("apps/**/migrations/**"))`
        ],
        ['seven migration globs', `!(${MIGRATIONS} || pathsChanged("**/*.sql") || pathsChanged("docs/**"))`],
        ['nine globs that RE2 has to look at every path for', `!(${ANYWHERE})`]
    ])('passes with half the budget to spare: %s', (_, source) => {
        expect(evaluate(source, release(200))).toMatchObject({ value: true })
        expect(spent).toBeLessThan(BUDGET / 2)
    })

    it.each([
        ['one conventional-commit pattern', everyChange(matches(CONVENTIONAL[0] as string))],
        ['seven migration globs', `!(${MIGRATIONS})`]
    ])('passes on the largest facts: %s', (_, source) => {
        expect(evaluate(source, release(2000))).toMatchObject({ value: true })
    })

    it('passes on the largest facts when the first line is searched, as the refusal says', () => {
        const three = CONVENTIONAL.slice(0, 3)
        const line = (pattern: string) => `c.message.split("\\n", 2)[0].matches("${pattern}")`

        expect(evaluate(everyChange(three.map(matches).join(' && ')), release(2000))).toMatchObject({
            error: { code: 'EXP-203', message: expect.stringContaining('such as the first line') }
        })
        expect(evaluate(everyChange(three.map(line).join(' && ')), release(2000))).toMatchObject({
            value: true
        })
    })

    it.each([
        ['**/*.md', 'README.md'],
        ['**/*.md', 'docs/a.md'],
        ['a/**/b', 'a/b'],
        ['a**/c', 'ac'],
        ['**/x', 'x'],
        ['a/*', 'a/b'],
        ['a?c', 'abc'],
        ['[ab]c', 'bc'],
        ['a]b', 'a]b'],
        ['', ''],
        ['apps/web', 'apps/web']
    ])('still matches %s with %s', (glob, path) => {
        expect(evaluate(`release.path.glob("${glob}")`, { path })).toMatchObject({ value: true })
    })

    it('matches a glob as before, whatever it starts and ends with', () => {
        const written = (...parts: string[]) =>
            fc.array(fc.constantFrom(...parts), { maxLength: 6 }).map((each) => each.join(''))
        const glob = written('a', 'b', '/', '.', '*', '**', '**/', '?', '[ab]', '[!a]', ']')
        const path = written('a', 'b', '/', '.', 'ab', ']')
        const { program } = compileCel('release.path.glob(release.glob)', 'rule.when')

        fc.assert(
            fc.property(glob, path, (glob, path) => {
                const out = evaluateCel(program as NonNullable<typeof program>, { release: { path, glob } })

                expect(out.value).toBe(globMatches(path, glob))
            }),
            { numRuns: 3000, seed: 7 }
        )
    })
})

// ── Every function ─────────────────────────────────────────────────────────────────────────────────

const facts = {
    tag: filled('a', 10_000),
    long: filled('a', LONG),
    needle: `ab${filled('a', 8000)}`,
    mixed: filled('éA', LONG),
    spaces: filled(' ', LONG),
    emoji: filled('😀', 64_000),
    commas: filled(',', LONG),
    half: filled('a', 30_000),
    digits: filled('1', LONG),
    version: `1.0.0-${filled('1.', 64_000)}1`,
    ranges: filled('>1.0.0 ', 63_000),
    units: filled('1ns', LONG - (LONG % 3)),
    json: `{"a":[${filled('[1,2,3,4,5,6,7,8],', 60_000)}[]]}`,
    fields: Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`k${i}`, filled('v', 100)])),
    // A map as large as json() reads one, and the same again.
    wide: Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [`k${i}`, 1])),
    again: Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [`k${i}`, 1])),
    // Each comparator of this range is read against the prerelease.
    ranged: filled('>1.0.0-1 ', 63_000),
    large: `1.0.0-${filled('9', 60_000)}`,
    changedPaths: paths
}

/** `names` as methods of a time, with `zone` given to each. */
const clock = (grant: string, zone: string) =>
    [
        'getDate',
        'getDayOfMonth',
        'getDayOfWeek',
        'getDayOfYear',
        'getFullYear',
        'getHours',
        'getMilliseconds',
        'getMinutes',
        'getMonth',
        'getSeconds'
    ].map((name) => `google.protobuf.Timestamp.${grant}${name}(${zone}): int`)
const both = (of: string, returns: string, ...args: string[]) =>
    args.flatMap((arg) => [`string.${of}(${arg}): ${returns}`, `string.grant_${of}(${arg}): ${returns}`])

/** At each of ten thousand items, which the budget does not let it reach with anything that costs much. */
function each(body: string) {
    return `release.tag.split("").all(c, ${body})`
}
/** As many times as the static bound allows one glob over every path. */
const nine = (body: string) => `[1, 2, 3, 4, 5, 6, 7, 8, 9].all(x, ${body})`

/** Each function, why the budget holds it, and the worst that can be given to it. */
const COSTS: [why: string, signatures: string[], worst: string[]][] = [
    [
        'gives its argument back',
        ['dyn(dyn): dyn'],
        [each('dyn(release.long) != c'), each('dyn(release.wide) != null')]
    ],
    ['reads a word', ['bool(bool): bool', 'bool(string): bool'], [each('bool(release.long) || true')]],
    [
        'charged for the characters or keys it counts',
        ['size(string): int', 'string.size(): int', 'size(bytes): int', 'bytes.size(): int'],
        [each('size(release.long) > 0 && release.long.size() > 0'), each('size(bytes(release.long)) > 0')]
    ],
    [
        'charged for the items or keys',
        [
            'size(list<dyn>): int',
            'list<dyn>.size(): int',
            'size(map<dyn, dyn>): int',
            'map<dyn, dyn>.size(): int'
        ],
        [
            each('size(release.changedPaths) > 0'),
            each('size(release.fields) + release.fields.size() > 0'),
            each('size(release.wide) + release.wide.size() > 0')
        ]
    ],
    [
        'charged for what they read and what they make',
        ['bytes(string): bytes', 'bytes(bytes): bytes', 'string(bytes): string', 'bytes.string(): string'],
        [
            each('bytes(bytes(release.long)).size() > 0'),
            each('string(bytes(release.long)) != bytes(release.long).string()')
        ]
    ],
    [
        'read a text once, which is charged as their argument',
        [
            ...['double(double)', 'double(int)', 'double(uint)', 'double(string)'].map((s) => `${s}: double`),
            ...[
                'grant_double(int)',
                'grant_double(uint)',
                'grant_double(double)',
                'grant_double(string)'
            ].map((s) => `${s}: dyn`)
        ],
        [each('double(release.digits) > 0.0 || true')]
    ],
    [
        'read a text once, which is charged as their argument',
        [
            ...['int(int)', 'int(double)', 'int(string)'].map((s) => `${s}: int`),
            ...['grant_int(int)', 'grant_int(double)', 'grant_int(string)'].map((s) => `${s}: dyn`),
            ...['uint(int)', 'uint(uint)', 'uint(double)', 'uint(string)'].map((s) => `${s}: uint`),
            ...['grant_uint(int)', 'grant_uint(uint)', 'grant_uint(double)', 'grant_uint(string)'].map(
                (s) => `${s}: dyn`
            )
        ],
        [each('int(release.digits) > 0 || true'), each('uint(release.digits) > 0u || true')]
    ],
    [
        'give back a text of the facts, or a short one',
        ['string', 'bool', 'int', 'uint', 'double'].map((of) => `string(${of}): string`),
        [each('string(release.long) != c')]
    ],
    [
        'look at one end of the text',
        ['string.startsWith(string): bool', 'string.endsWith(string): bool'],
        [
            each('release.long.startsWith(release.needle) || release.long.endsWith(release.needle) || true'),
            each(
                'release.long.startsWith(release.long + c) || release.long.endsWith(c + release.long) || true'
            )
        ]
    ],
    [
        'charged for a long needle',
        both('contains', 'bool', 'string'),
        [
            each('release.long.contains(release.needle) || true'),
            each('release.long.contains(release.long + c) || true')
        ]
    ],
    [
        'charged for a long needle, and as their argument',
        both('indexOf', 'int', 'string', 'string, int'),
        [
            each('release.long.indexOf(release.needle) < 0 || true'),
            each('release.emoji.indexOf("z", 30000) < 0'),
            each('release.long.indexOf(release.long + c) < 0')
        ]
    ],
    [
        'charged for every needle',
        both('lastIndexOf', 'int', 'string', 'string, int'),
        [
            each('release.long.lastIndexOf(release.needle) < 0 || true'),
            each('release.long.lastIndexOf(release.long + c) < 0')
        ]
    ],
    [
        'one pass to the place, charged as their argument',
        both('substring', 'string', 'int', 'int, int'),
        [each('release.emoji.substring(30000) != c')]
    ],
    [
        'charged for each run of letters that is put back by itself',
        [...both('lowerAscii', 'string', ''), ...both('upperAscii', 'string', '')],
        [
            each('release.mixed.lowerAscii() != c'),
            each('release.mixed.upperAscii() != c'),
            each('release.long.upperAscii() != c')
        ]
    ],
    ['one pass, charged as its argument', ['string.trim(): string'], [each('release.spaces.trim() != c')]],
    [
        'charged for each instruction at each character, and for compiling',
        ['string.matches(string): bool', 'string.grant_re2_matches(string): bool'],
        [
            each('release.long.matches("[ab]{200}[cd]") || true'),
            each('release.tag.matches("(?:a|a|a|a|a|a|a|a){60}[0-9]") || true'),
            each('c.matches(c + ".{1000}.{1000}.{1000}.{1000}.{1000}") || true'),
            each('c.matches("(?i)[B-\\\\x{1E942}]{30}" + c) || true'),
            // Many wide ranges, read three times over: from the start, and to a quote that nothing ends.
            each(`c.matches("(?i)^[${'B-\u{1E942}'.repeat(100)}]" + c + "\\\\Q") || true`),
            each('c.matches("\\\\pL{1000}" + c) || true'),
            each('release.long.matches(release.long + c) || true'),
            // Anchored over a long text, past what re2js backtracks through: each instruction at each character.
            each('release.long.matches("^[^\\\\n]*$") || true'),
            each('release.long.matches("^(?:a*){100}[0-9]") || true')
        ]
    ],
    [
        'stops past the longest list, and is charged for a long separator',
        both('split', 'list<string>', 'string', 'string, int'),
        [
            each('size(release.commas.split(",")) > 0 || true'),
            each('size(release.long.split(release.needle)) > 0'),
            each('size(release.long.split("", 1)) > 0'),
            each('size(release.tag.split("")) > 0'),
            each('size(release.long.split(release.long + c)) > 0')
        ]
    ],
    [
        'charged for the list and for the text it makes, which is checked first',
        [
            'list<string>.join(): string',
            'list<string>.join(string): string',
            'list<dyn>.grant_join(): string',
            'list<dyn>.grant_join(string): string'
        ],
        [
            'release.changedPaths.join(",") != ""',
            each('["a", "b"].join(release.half) != c'),
            each('release.changedPaths.join(release.long) != c || true')
        ]
    ],
    [
        'charged for every byte, and for every list and item it makes',
        ['bytes.json(): map<dyn, dyn>'],
        [each('bytes(release.json).json() != {}')]
    ],
    [
        'charged as their argument and for what they make',
        ['bytes.hex(): string', 'bytes.base64(): string'],
        [each('bytes(release.half).hex() != c'), each('bytes(release.half).base64() != c')]
    ],
    ['reads one byte', ['bytes.at(int): int'], [each('bytes(release.long).at(60000) > 0')]],
    [
        'read a text once, which is charged as their argument',
        [
            'timestamp(string): google.protobuf.Timestamp',
            'timestamp(int): google.protobuf.Timestamp',
            'grant_timestamp(string): dyn',
            'grant_timestamp(int): dyn'
        ],
        [each('timestamp(release.long) < now || true'), each('timestamp("2026-01-31T09:00:00Z") > now')]
    ],
    [
        'charged for each character, as it is read part by part',
        ['duration(string): google.protobuf.Duration', 'grant_duration(string): dyn'],
        [each('duration(release.units) > duration("1h") || true')]
    ],
    [
        'read a number',
        ['getHours', 'getMinutes', 'getSeconds', 'getMilliseconds'].map(
            (name) => `google.protobuf.Duration.${name}(): int`
        ),
        [each('duration("1h").getHours() + duration("1s").getMilliseconds() > 0')]
    ],
    [
        'read a field of a time as UTC',
        [...clock('', ''), 'google.protobuf.Timestamp.grant_getDayOfYear(): int'],
        [each('now.getDayOfYear() + now.getFullYear() + now.getDate() > 0')]
    ],
    [
        'charged for reading the clock of a zone',
        [...clock('', 'string'), ...clock('grant_', 'string')],
        [
            each(
                'now.getDayOfYear("America/Argentina/ComodRivadavia") + now.getHours("Asia/Kathmandu") >= 0'
            ),
            each('now.getHours(c + release.long) >= 0 || true')
        ]
    ],
    [
        'charged for making a formatter',
        ['timeOfDay(google.protobuf.Timestamp, string): string'],
        [each('timeOfDay(now, "Asia/Kathmandu") != c'), each('timeOfDay(now, c + release.long) != c || true')]
    ],
    [
        'reads names alone',
        ['has(ast): bool', 'grant_has(ast): bool'],
        [each('has(release.fields.k1) && has(release.fields)')]
    ],
    [
        'run each part as a node, which is charged',
        [
            'list<dyn>.all(ast, ast): bool',
            'list<dyn>.exists(ast, ast): bool',
            'list<dyn>.exists_one(ast, ast): bool',
            'list<dyn>.map(ast, ast): list<dyn>',
            'list<dyn>.map(ast, ast, ast): list<dyn>',
            'list<dyn>.filter(ast, ast): list<dyn>'
        ],
        ['release.changedPaths.map(p, p).filter(p, true).exists_one(p, p == "") || true']
    ],
    [
        'charged path by path, as a search',
        ['grant_paths_changed(dyn, string): bool'],
        [
            nine('pathsChanged("**a**a**a*z")'),
            nine('pathsChanged("apps/**/*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*z")'),
            nine('pathsChanged(string(x) + release.long) || true'),
            nine('pathsChanged("**a" + string(x) + "[") || true')
        ]
    ],
    [
        'charged for a long needle and for each character it takes apart',
        ['string.replace(string, string): string'],
        [
            each('release.long.replace("a", "") != c'),
            each('release.long.replace(release.needle, "") != c'),
            each('release.long.replace("", "x") != c || true'),
            each('release.long.replace(release.half, release.long) != c || true'),
            each('release.long.replace("a", release.long) != c || true')
        ]
    ],
    [
        'charged as a search, and for writing the glob out',
        ['string.glob(string): bool'],
        [
            each('release.long.glob("**a**a**z") || true'),
            each('release.long.glob(release.long + c) || true'),
            each('release.long.glob(release.tag + c) || true')
        ]
    ],
    [
        'one pass, charged as its argument',
        ['semver(string): map<dyn, dyn>'],
        [each('semver(release.version).major >= 0'), each('semver(release.long).major >= 0 || true')]
    ],
    [
        'charged for both versions',
        ['semverCompare(string, string): int'],
        [
            each('semverCompare(release.version, release.version + "1") < 1'),
            each('semverCompare(release.large, release.large + "9") < 1')
        ]
    ],
    [
        'charged for the range',
        ['semverSatisfies(string, string): bool'],
        [
            each('semverSatisfies("1.0.0", release.ranges) || true'),
            each('semverSatisfies(release.version, "^1") || true'),
            each('semverSatisfies(release.version, release.ranged) || true'),
            each('semverSatisfies(release.large, release.ranged) || true')
        ]
    ]
]

/**
 * The operators are in no registry: each with the largest it can be given on both sides. Of a map, the
 * library lists every key to name its type, and `==` and `in` list those of both before they tell their number.
 */
const OPERATORS = [
    each('release.long == release.long + c || release.long < release.long + c || true'),
    each('(release.long + release.long).size() > 0 || true'),
    each('release.changedPaths == release.changedPaths + [] && release.changedPaths != []'),
    each('release.wide == release.again'),
    each('c in release.wide || release.long in release.changedPaths || true'),
    each('(release.wide ? true : true) || !release.wide || -release.wide > 0 || true'),
    each('(release.wide || false) || (release.wide && true) || true'),
    each('[release.wide] in [[{}]] || true'),
    'release.wide in release.tag.split("").map(c, {})',
    '[release.wide] in release.tag.split("").map(c, [{}])'
]

/** Refused when a condition is saved, or Grant's own way in. */
const UNREACHABLE = [
    ...[
        'string',
        'bool',
        'int',
        'uint',
        'double',
        'map<dyn, dyn>',
        'list<dyn>',
        'bytes',
        'null',
        'type',
        'google.protobuf.Timestamp',
        'google.protobuf.Duration',
        'OptionalNamespace',
        'CelNamespace'
    ].map((of) => `type(${of}): type`),
    'optional<dyn>.hasValue(): bool',
    'optional<A>.value(): A',
    'optional<dyn>.or(ast): optional<dyn>',
    'optional<dyn>.orValue(ast): dyn',
    'OptionalNamespace.none(): optional<T>',
    'OptionalNamespace.of(A): optional<A>',
    'CelNamespace.bind(ast, dyn, ast): dyn',
    'grant_evaluator(): bool'
]

/** A unit is about 100 ns at the worst, a second for the budget: this is there for what hangs. */
const LONGEST_MS = 30_000

it('keeps compiled patterns by what they hold, not only by their number', () => {
    checkPattern('.{1000}0')
    expect(isKept('.{1000}0')).toBe(true)
    for (let index = 1; index <= 600; index += 1) checkPattern(`.{1000}${index}`)
    expect(isKept('.{1000}0')).toBe(false)
}, 60_000)

// The test runs on Node; the package's own types stay free of it. Vitest runs it with --expose-gc.
const host = globalThis as unknown as {
    gc: () => void
    process: { memoryUsage(): { heapUsed: number; external: number } }
}
const MEGABYTE = 1024 * 1024

/** What `work` leaves held, in MB: on the heap and in the typed arrays outside it. */
function retained(work: () => void): number {
    const used = () => {
        host.gc()
        host.gc()
        const { heapUsed, external } = host.process.memoryUsage()

        return (heapUsed + external) / MEGABYTE
    }
    const before = used()

    work()

    return used() - before
}

describe('what compiled patterns hold', () => {
    const each = (count: number, pattern: (index: number) => string) => () => {
        for (let index = 0; index < count; index += 1) checkPattern(pattern(index))
    }

    // re2js would build a second form of a pattern that starts with `^`, which copies a class into every
    // instruction: 8 MB for these, against 80 KB without it.
    it.each([
        ['a Unicode class repeated', (i: number) => `^\\pL{900}${i}`],
        ['a negated one, folding case', (i: number) => `(?i)^\\PL{900}${i}`],
        ['one between brackets, after \\A', (i: number) => `\\A[^\\pL\\pN]{900}${i}`],
        ['one after an alternative that matches nothing', (i: number) => `[^\\s\\S]x|^\\pL{900}${i}`]
    ])('is no copy of a class for each instruction: %s', (_, pattern) => {
        expect(retained(each(40, pattern))).toBeLessThan(20)
    })

    // Letters apart from one another and from their other case: folded, two ranges or more each.
    const taken = new Set<number>()
    const near = (code: number) => [code - 1, code, code + 1].some((each) => taken.has(each))
    const apart = Array.from({ length: 0x3000 }, (_, code) => code)
        .filter((code) => {
            const lower = String.fromCodePoint(code)
            const upper = lower.toUpperCase()
            const other = upper.codePointAt(0) as number

            if (upper === lower || upper.length !== 1 || lower !== lower.toLowerCase()) return false
            // Neither the letter nor its other case beside one that is there already, or each other.
            if (near(code) || near(other) || Math.abs(other - code) < 2) return false

            taken.add(code).add(other)

            return true
        })
        .map((code) => String.fromCodePoint(code))
        .join('')
    // Every other code point, so that each is a range of its own.
    const many = Array.from({ length: 480 }, (_, i) => String.fromCodePoint(0x100 + 2 * i)).join('')
    // As many ranges as few characters can write: each of these folds to tens of them.
    const scattered = 'ɐ-ʯⱠ-Ɀƀ-ɏ꜠-ꟿᲀ-Ჿ'
    // Each fills the store with one shape and searches with all of it, as a search makes a pattern hold more.
    it.each([
        ['folded ranges written out', (i: number) => `(?i)^[${scattered}]{980}${i}`, 'a'],
        ['folded letters, apart from one another', (i: number) => `(?i)^[${apart}]{980}${i}`, 'a'],
        ['many ranges', (i: number) => `^[${many}]{990}${i}`, 'a'],
        ['words that a search looks for', (i: number) => `(?:ab|cd|ef|gh){32}${i}`, 'abcdefgh'],
        ['many words', (i: number) => `(?:ab|c|de|f){100}${i}`, 'abcde'],
        ['words in many places', (i: number) => `${'(?:ab|c|de|f|gh|i|jk|l){2}'.repeat(16)}${i}`, 'abcde'],
        ['captures repeated', (i: number) => `(?:${'()'.repeat(32)}){990}${i}`, 'a'],
        ['threads of a search', (i: number) => `(?:a?){1000}x${i}`, 'a'.repeat(100)],
        ['threads of one from the start', (i: number) => `^(?:a?){1000}x${i}`, 'a'.repeat(1000)],
        ['threads of one with a group', (i: number) => `(a{0,1000})b${i}`, 'a'.repeat(100)],
        ['classes', (i: number) => `${i}${'\\pL'.repeat(169)}`.slice(0, 512), 'a'],
        ['ordinary ones', (i: number) => `^release/v\\d+-${i}$`, 'release/v1-1'],
        ['ordinary ones with alternatives', (i: number) => `^(feat|fix|docs)(\\([^)]*\\))?: ${i}`, 'fix: 1']
    ])('is under 100 MB with the store full of %s', (name, pattern, text) => {
        // Which drops what was there.
        each(1000, (i) => `flush ${i} before ${name}`)()

        expect(
            retained(() => {
                for (let index = 0; index < 1000; index += 1) {
                    re2Matches(text, pattern(index))
                    re2FullMatch(text, pattern(index))

                    if (!isKept(pattern(0))) break
                }
            })
        )
            // Less what was dropped of the flush, some 5 MB.
            .toBeLessThan(95)
    })

    // Counted for more than it holds, a pattern in use is dropped, and each search compiles it again.
    it('keeps a thousand ordinary globs', () => {
        const globs = Array.from({ length: 1000 }, (_, i) =>
            globToRe2(`services/payments-gateway-${i}/src/main/resources/**/*.sql`)
        )

        for (const glob of globs) checkPattern(glob)

        expect(globs.filter((glob) => !isKept(glob))).toEqual([])
    })

    it('keeps the long anchored patterns that a condition tests each text against', () => {
        const patterns = Array.from({ length: 7 }, (_, i) => `^${i}${'a'.repeat(498)}`)
        const body = patterns.map((_, i) => `!c.matches(release.p${i})`).join(' && ')
        const named = Object.fromEntries(patterns.map((pattern, i) => [`p${i}`, pattern]))
        const out = evaluate(`["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].all(c, ${body})`, named)

        expect(out.error).toBeUndefined()
        expect(patterns.filter((pattern) => !isKept(pattern))).toEqual([])
    })

    // A pattern cut out of a long text is a view of it, which as a key would keep all of it.
    it('is no more than the patterns where they are cut out of long texts', () => {
        const held = retained(() => {
            for (let index = 0; index < 500; index += 1) {
                const message = `^release/${index}-and-the-rest-of-the-line\n`.padEnd(65_536, 'x')

                checkPattern(message.split('\n')[0] as string)
                checkPattern(message.substring(1, 30))
            }
        })

        expect(held).toBeLessThan(10)
    })

    it('is small after a condition that adds what it reads to a pattern', () => {
        const changes = Array.from({ length: 60 }, (_, index) => ({ message: `message ${index}` }))
        const held = retained(() =>
            evaluate('release.changes.all(c, c.message.matches("^\\\\pL{900}" + c.message) || true)', {
                changes
            })
        )

        expect(held).toBeLessThan(50)
    })
})

describe('every function a condition can call', () => {
    it('is on the list of what holds it', () => {
        const listed = [...COSTS.flatMap(([, signatures]) => signatures), ...UNREACHABLE]

        expect(
            celDefinitions('rule.when')
                .functions.map(({ signature }) => signature)
                .sort()
        ).toEqual(listed.sort())
    })

    it.each([
        'type(release.tag) == string',
        'optional.of(1).hasValue()',
        'cel.bind(a, 1, a == 1)',
        'grant_evaluator()'
    ])('is refused when it is saved: %s', (source) => {
        expect(compileCel(source, 'rule.when').program).toBeUndefined()
    })

    it.each([...COSTS.flatMap(([, , worst]) => worst), ...OPERATORS])(
        'is held to the budget: %s',
        (source) => {
            const out = evaluate(source, facts)

            expect(out.ms).toBeLessThan(LONGEST_MS)
        }
    )
})
