// SPDX-License-Identifier: Apache-2.0
// What a condition means, against the CEL language definition (cel-spec, doc/langdef.md). Each table names
// the section its cases come from; the cases are written here, none are copied from the spec's own test data.
// Where Grant answers otherwise, the difference is listed below and on the docs page, and the two lists are
// held to each other.
import { describe, expect, it } from 'vitest'
import { compileCel, evaluateCel } from './cel.ts'

const activation = () => ({
    release: {
        tag: 'v1.4.0',
        count: 3,
        list: ['a', 'b'],
        nothing: null,
        changes: [{ author: 'ann' }, { author: 'bob' }],
        // Maps the library cannot tell the type of.
        odd: { constructor: 'x', other: 1 },
        holes: { first: undefined }
    },
    now: new Date('2026-12-07T03:00:00.123Z')
})

/** The value, or the code of what refused the expression when it was compiled or evaluated. */
function run(source: string): unknown {
    const { program, issues } = compileCel(source, 'input.default')

    if (!program) return issues[0]?.code

    const { value, error } = evaluateCel(program, activation())

    if (error) return error.code

    return value instanceof Date ? value.toISOString() : value
}

type Case = [source: string, expected: unknown]

const CONFORMS: [section: string, cases: Case[]][] = [
    [
        'Syntax',
        [
            ['1 + 2 * 3 == 7 && (1 + 2) * 3 == 9', true],
            ['10 - 4 - 3', 3],
            ['-(2) * 3', -6],
            ['!!true', true],
            ['1 < 2 == true', true],
            ['true ? 1 : false ? 2 : 3', 1],
            ['false || true && false', false],
            ['0x1F + 1e1 + 1.5E+1', 'EXP-121'],
            ['0x1F', 31],
            ['1.5E+2', 150],
            ['\'a\' == "a"', true],
            ["'''x''x'''", "x''x"],
            ['r"\\d" == "\\\\d"', true],
            ['"\\x41\\u0041\\U00000041\\101"', 'AAAA'],
            ['"\\a\\b\\f\\n\\r\\t\\v\\?\\"\\\'\\`".size()', 11],
            ['"\\s"', 'EXP-100'],
            ['"\\uD83D"', 'EXP-100'],
            ['[1, 2,].size() + {"a": 1,}.size()', 3],
            ['1 // a comment', 1],
            ['as == 1', 'EXP-100'],
            ['{"in": 1}.in', 'EXP-101']
        ]
    ],
    [
        'Name Resolution',
        [
            ['release.tag', 'v1.4.0'],
            ['release . tag', 'v1.4.0'],
            ['release["tag"]', 'v1.4.0'],
            ['size(release.list)', 2],
            ['unknown', 'EXP-110'],
            ['release.absent', 'EXP-200']
        ]
    ],
    [
        'Numeric Values',
        [
            ['9223372036854775807 - 1 == 9223372036854775806', true],
            ['9007199254740993 == 9007199254740992', false],
            ['1u + 1u == 2u', true],
            ['1 + 1u', 'EXP-121'],
            ['2 * 2.0', 'EXP-121'],
            ['7 / 2', 3],
            ['-7 / 2', -3],
            ['-7 % 2', -1],
            ['7 % -2', 1],
            ['7.0 / 2.0', 3.5],
            ['1.0 / 0.0 > 1e308', true],
            ['1.5 % 1.0', 'EXP-121']
        ]
    ],
    [
        'Equality',
        [
            ['1 == "1"', 'EXP-121'],
            ['dyn(1) == "1"', false],
            ['dyn(1) == 1u', true],
            ['release.count == 3.0', true],
            ['[1, 2] == [1, 2] && [1, 2] != [2, 1]', true],
            ['{"a": 1, "b": 2} == {"b": 2, "a": 1}', true],
            ['null == null && release.nothing == null', true],
            ['release.nothing == false', false],
            ['0.0 / 0.0 == 0.0 / 0.0', false],
            ['0.0 / 0.0 != 0.0 / 0.0', true]
        ]
    ],
    [
        'Ordering',
        [
            ['"a" < "b" && "Z" < "a" && false < true', true],
            ['1 < 1.5 && dyn(1) < 2u', true],
            ['duration("1h") < duration("2h")', true],
            ['timestamp("2026-01-01T00:00:00Z") < now', true],
            ['release.tag < 5', 'EXP-121'],
            ['!(release.nothing < 5)', 'EXP-121'],
            ['now > release.count', 'EXP-121'],
            ['[1] < [2]', 'EXP-121']
        ]
    ],
    [
        'Logical Operators',
        [
            // An error on one side stands only if the other side does not settle the answer.
            ['false && 1 / 0 > 0', false],
            ['1 / 0 > 0 && false', false],
            ['true || 1 / 0 > 0', true],
            ['1 / 0 > 0 || true', true],
            ['release.absent || true', true],
            ['true && 1 / 0 > 0', 'EXP-201'],
            ['1 / 0 > 0 || false', 'EXP-201'],
            ['!(1 / 0 > 0)', 'EXP-201'],
            ['dyn("x") || false', 'EXP-200'],
            ['false ? 1 / 0 : 42', 42],
            ['true ? 1 / 0 : 42', 'EXP-201']
        ]
    ],
    [
        'Macros',
        [
            ['release.changes.all(c, c.author != "")', true],
            ['release.changes.exists(c, c.author == "bob")', true],
            ['release.changes.exists_one(c, c.author == "bob")', true],
            ['[0, 1].all(x, 1 / x > 1)', false],
            ['[1, 0].all(x, 1 / x > 0)', 'EXP-201'],
            ['[0, 1].exists(x, 1 / x > 0)', true],
            ['[0, 2].exists(x, 1 / x > 1)', 'EXP-201'],
            ['[0, 1].exists_one(x, 1 / x > 0)', 'EXP-201'],
            ['[1, 2, 3].map(x, x * 2) == [2, 4, 6]', true],
            ['[1, 2, 3, 4].map(n, n % 2 == 0, n * 2) == [4, 8]', true],
            ['[1, 2, 3].filter(i, i % 2 > 0) == [1, 3]', true],
            ['{"a": 1, "b": 2}.map(k, k) == ["a", "b"]', true],
            ['release.nothing.all(x, true)', 'EXP-200']
        ]
    ],
    [
        'Field Selection',
        [
            ['has(release.tag)', true],
            ['has(release.absent)', false],
            // Present, though it holds null.
            ['has(release.nothing)', true],
            ['has(release.nothing.x)', false],
            ['release.list[1]', 'b'],
            ['release.list[2]', 'EXP-202'],
            ['release.list[-1]', 'EXP-202'],
            ['release["absent"]', 'EXP-200']
        ]
    ],
    [
        'Aggregate Values',
        [
            ['[1] + [2, 3] == [1, 2, 3]', true],
            ['{1: "x"}[1]', 'x'],
            ['2 in [1, 2] && "a" in {"a": 1}', true],
            ['1 in []', false],
            ['"b" in "abc"', 'EXP-121'],
            ['size({"a": 1}) + size("héllo") + size(b"\\xc3\\xa9")', 8]
        ]
    ],
    [
        'Overflow',
        [
            ['9223372036854775807 + 1', 'EXP-206'],
            ['-9223372036854775808 - 1', 'EXP-206'],
            ['9223372036854775807 * 2', 'EXP-206'],
            ['int(9.9e18)', 'EXP-206'],
            ['double("1e400")', 'EXP-206'],
            ['duration("9223372037s")', 'EXP-206'],
            ['1 / 0', 'EXP-201'],
            ['1 % 0', 'EXP-201']
        ]
    ],
    [
        'Regular Expressions',
        [
            ['"foobar".matches("oob")', true],
            ['"abc".matches("^b$")', false],
            ['"abc".matches("(?i)ABC")', true],
            ['"é".matches("\\\\p{L}")', true],
            ['"a\\nb".matches("a.b")', false],
            ['"aaa".matches("(a)\\\\1")', 'EXP-130']
        ]
    ],
    [
        'Standard Environment, String Functions',
        [
            ['"hello".contains("ell") && "hello".startsWith("he") && "hello".endsWith("lo")', true],
            ['"🚀a".size()', 2]
        ]
    ],
    [
        'Standard Environment, Arithmetic Operators',
        [
            ['now + duration("1h")', '2026-12-07T04:00:00.123Z'],
            ['now - duration("1h")', '2026-12-07T02:00:00.123Z'],
            ['now - timestamp("2026-12-07T02:00:00.123Z") == duration("1h")', true],
            ['duration("1m") + duration("1s") == duration("61s")', true],
            ['duration("1m") - duration("1s") == duration("59s")', true],
            ['"a" + "b"', 'ab']
        ]
    ],
    [
        'Standard Environment, Date/Time Functions, and Timezones',
        [
            ['timestamp("2023-12-25T00:00:00Z").getDate()', 25],
            ['timestamp("2023-12-25T00:00:00Z").getDate("America/Los_Angeles")', 24],
            ['timestamp("2023-12-25T00:00:00Z").getDayOfMonth("America/Los_Angeles")', 23],
            ['timestamp("2023-12-25T12:00:00Z").getDayOfWeek()', 1],
            ['timestamp("2023-12-25T12:00:00Z").getDayOfYear()', 358],
            ['timestamp("2023-12-25T12:00:00Z").getMonth()', 11],
            ['timestamp("2023-12-25T12:00:00Z").getFullYear()', 2023],
            ['timestamp("2023-12-25T12:30:45.500Z").getMinutes()', 30],
            ['timestamp("2023-12-25T12:30:45.500Z").getSeconds()', 45],
            ['timestamp("2023-12-25T12:30:45.500Z").getMilliseconds()', 500],
            ['timestamp("2023-12-25T12:00:00Z").getHours()', 12],
            ['timestamp("2023-12-25T12:00:00Z").getHours("+07:00")', 19],
            ['timestamp("2023-12-25T12:00:00Z").getHours("-02:30")', 9],
            ['timestamp("2023-12-25T12:00:00Z").getHours("CET")', 13],
            ['now.getHours("Europe/Nowhere")', 'EXP-404'],
            ['duration("3h").getHours() + duration("1h30m").getMinutes()', 93],
            ['duration("1m30s").getSeconds()', 90]
        ]
    ],
    [
        'Standard Environment, Types and Conversions',
        [
            ['int(3.9) + int(-3.9) + int("-5")', -5],
            ['double(10) + double("3.14")', 13.14],
            ['string(123) + string(true) + string(1.0) + string(b"hi")', '123true1hi'],
            ['bool("true") && !bool("FALSE")', true],
            ['dyn(1) == 1', true],
            ['duration("1h30m") == duration("90m") && duration("-1.5h") < duration("0s")', true],
            ['timestamp("2023-08-26T12:39:00-07:00")', '2023-08-26T19:39:00.000Z'],
            ['timestamp("2023-02-29T00:00:00Z")', 'EXP-121'],
            ['int("1.5")', 'EXP-121'],
            ['double(1u) == 1.0 && uint("7") == 7u && uint(3.9) == 3u', true],
            ['uint(-0.5)', 'EXP-206']
        ]
    ]
]

/** Each as the docs page says it, word for word. */
const DIFFERS: [difference: string, cases: Case[]][] = [
    // On purpose.
    [
        '`has(x.y)` is false where `x` is anything but a map, such as text, a list or a time. CEL raises an error there.',
        [
            ['has(release.tag.y)', false],
            ['has(release.list.y)', false],
            ['has(now.getTime)', false]
        ]
    ],
    [
        '`type()`, `cel.bind()` and the optional syntax (`a.?b`, `.or()`) are not allowed.',
        [
            ['type(1)', 'EXP-130'],
            ['cel.bind(x, 1, x)', 'EXP-130'],
            ['release.?tag', 'EXP-101'],
            ['release.tag.or("a")', 'EXP-130']
        ]
    ],
    [
        'Comprehensions nest at most two deep, and an expression that could cost too much is refused.',
        [
            ['[1].all(a, [1].all(b, [1].all(c, true)))', 'EXP-130'],
            ['release.changes.all(a, release.changes.all(b, a.author == b.author))', 'EXP-142']
        ]
    ],
    // What Grant does not have.
    ['A number cannot start with a dot: write `0.5`.', [['.5', 'EXP-101']]],
    ['No field or key can be named `__proto__`.', [['release.__proto__', 'EXP-130']]],
    ['A name cannot start with a dot.', [['.release.tag', 'EXP-101']]],
    [
        'The items of a list or map literal must be of one type.',
        [
            ['[1, "a"]', 'EXP-120'],
            ['{1: "a", "b": 2}', 'EXP-120']
        ]
    ],
    [
        '`has()` takes a plain path such as `has(a.b.c)`, not one with an index such as `has(a[0].b)`.',
        [['has(release.changes[0].author)', 'EXP-120']]
    ],
    [
        'There is no `matches(text, pattern)`: write `text.matches(pattern)`.',
        [['matches("foobar", "foo")', 'EXP-121']]
    ],
    [
        'A time or a duration cannot be turned into an `int` or a `string`, nor into its own type again.',
        [
            ['int(now)', 'EXP-121'],
            ['string(now)', 'EXP-121'],
            ['string(duration("1s"))', 'EXP-121'],
            ['timestamp(now)', 'EXP-121'],
            ['duration(duration("1s"))', 'EXP-121']
        ]
    ],
    ['`int()` does not take a `uint`.', [['int(1u)', 'EXP-121']]],
    ['`duration("0")` is refused: write `duration("0s")`.', [['duration("0")', 'EXP-121']]],
    [
        '`json()` cannot read bytes that were joined with `+`.',
        [['(bytes("{") + bytes("}")).json().size()', 'EXP-200']]
    ],
    // Where the answer is not CEL's.
    [
        '`a == b < c` is read as `a == (b < c)`, not as `(a == b) < c`. Publishing warns of it.',
        [['false == 1 < 2', false]]
    ],
    [
        'A duration written before a time, as in `duration("1h") + now`, is taken for a duration. Publishing warns of it.',
        [['duration("1h") + now > now', 'EXP-121']]
    ],
    [
        'Text is ordered by UTF-16 units, so characters such as emoji sort before some that CEL puts first.',
        [['"\\uffff" < "\\U00010000"', false]]
    ],
    [
        'Times are kept to the millisecond.',
        [['timestamp("2026-01-01T00:00:00.000000001Z") > timestamp("2026-01-01T00:00:00Z")', false]]
    ],
    [
        '`getMilliseconds()` of a duration is its whole length in milliseconds.',
        [['duration("1.234s").getMilliseconds()', 1234]]
    ],
    // Where CEL raises an error and Grant gives a value.
    ['A map literal with the same key twice keeps the last value.', [['{"a": 1, "a": 2}["a"]', 2]]],
    [
        'A map literal drops a key named `constructor` or `prototype`.',
        [['{"constructor": 1}.size() + {"prototype": 1}.size()', 0]]
    ],
    [
        'A map of the facts with a key named `constructor` cannot be read, except with `has()`.',
        [
            ['release.odd.other', 'EXP-200'],
            ['size(release.odd)', 'EXP-200'],
            ['release.odd == release.odd', 'EXP-200'],
            ['"other" in release.odd', 'EXP-200'],
            ['has(release.odd.other)', true]
        ]
    ],
    ['A map literal takes a `double` or `null` as a key.', [['{1.5: 1}.size() + {null: 1}.size()', 2]]],
    [
        'A whole number outside the range of `int` can be written, or reached by negating or dividing the smallest one.',
        [
            ['9223372036854775808', '9223372036854775808'],
            ['(-9223372036854775808) / -1', '9223372036854775808']
        ]
    ],
    [
        'A time before year 1 or after year 9999 reached by adding to a time, and a sum of durations past the longest one, are not errors.',
        [
            ['timestamp("9999-12-31T23:00:00Z") + duration("2h")', '+010000-01-01T01:00:00.000Z'],
            ['duration("2562047h") + duration("2562047h") > duration("2562047h")', true]
        ]
    ]
]

/** Known, and nothing a user writes brings it about: facts read from JSON hold no undefined. */
const KNOWN: Case[] = [
    ['size(release.holes)', 'EXP-200'],
    ['release.holes == release.holes', 'EXP-200'],
    ['"first" in release.holes', 'EXP-200']
]

describe('CEL conformance', () => {
    it.each(KNOWN)('%s fails on a map whose first value is undefined', (source, expected) => {
        expect(run(source)).toEqual(expected)
    })

    describe.each(CONFORMS)('%s', (_section, cases) => {
        it.each(cases)('%s', (source, expected) => {
            expect(run(source)).toEqual(expected)
        })
    })

    describe('differences', () => {
        it.each(DIFFERS)('%s', (_difference, cases) => {
            for (const [source, expected] of cases) {
                expect(run(source), source).toEqual(expected)
            }
        })
    })

    it('has on the docs page each difference, and no other', () => {
        // The test runs on Node; the package's own types stay free of it.
        type Fs = { readFileSync(path: string, encoding: 'utf8'): string }
        const node = globalThis as unknown as { process: { getBuiltinModule(id: 'node:fs'): Fs } }
        const { dirname } = import.meta as unknown as { dirname: string }
        const page = node.process
            .getBuiltinModule('node:fs')
            .readFileSync(`${dirname}/../../../apps/docs/src/content/docs/expressions.md`, 'utf8')
        const section = page.split('\n## Where Grant differs from CEL\n')[1]?.split('\n## ')[0] ?? ''
        // A list item and the indented lines that carry it on.
        const listed = (section.match(/^- .*(\n {2}.*)*/gm) ?? []).map((item) =>
            item.slice(2).replace(/\s+/g, ' ')
        )

        expect(listed).toEqual(DIFFERS.map(([difference]) => difference))
    })
})
