// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { type CompiledProgram, celDefinitions, compileCel, evaluateCel, parseCel } from './cel.ts'
import { judgeNames, type NameJudgement, type Presence, walkNames } from './names.ts'

/**
 * A release a run may be without `a`, `b` and `c` of, whose `n` field may hold null, and an environment that
 * may be null. A name that holds null is there; what is under it is not.
 */
const PRESENCE: Record<string, Presence> = {
    'release.tag': 'always',
    'release.flag': 'always',
    'release.fields': 'always',
    'release.fields.a': 'sometimes',
    'release.fields.b': 'sometimes',
    'release.commit': 'always',
    'release.commit.sha': 'always',
    'release.fields.c': 'sometimes',
    'release.fields.c.sub': 'always',
    'release.fields.n': 'always',
    'release.fields.n.name': 'sometimes',
    'environment.name': 'sometimes',
    'environment.id': 'sometimes'
}
/** What `in` cannot look in: it holds null now and then, or it is a text. */
const NO_MAP: Record<string, Presence> = {
    environment: 'sometimes',
    'release.fields.n': 'sometimes',
    'release.tag': 'never',
    'release.flag': 'never',
    'release.commit.sha': 'never',
    'release.fields.a': 'never',
    'release.fields.b': 'never'
}
/** What lacks the names under it only where it holds null, which a comparison with null rules out. */
const NULLABLE = ['environment', 'release.fields.n']
const presenceOf = (
    path: readonly (string | number)[],
    length: number,
    by?: 'map' | 'name' | 'range' | 'asked',
    notNull?: boolean
): Presence => {
    const name = path.slice(0, length).join('.')
    const holder = path.slice(0, by === 'map' ? length : length - 1).join('.')

    if (notNull && NULLABLE.includes(holder) && (by === 'map' || PRESENCE[name])) return 'always'

    return by === 'map' ? (NO_MAP[name] ?? 'always') : (PRESENCE[name] ?? 'never')
}

/** `never release.nope`, or `asked never release.fields.nope`, up to the first name that may not be there. */
const told = ({ reads }: NameJudgement) => [
    ...new Set(
        reads.map(
            ({ asked, presence, path, length }) =>
                `${asked ? 'asked ' : ''}${presence} ${path.slice(0, length).join('.')}`
        )
    )
]
const judged = (source: string) => judgeNames(source, 'rule.when', presenceOf)

describe('judgeNames', () => {
    it.each([
        'release.tag == "v1"',
        'release.fields.exists(k, k == "a")',
        'size(release.fields) > 0 && environment == null',
        // A key that is worked out is no name.
        'release.fields[release.tag] == 1',
        // The variable of a comprehension is the element, whatever it is called.
        '[release.fields].all(release, release.nope == 1)',
        // Its error is taken over by the other side's answer.
        'release.nope == 1 || true',
        'release.nope == 1 && false',
        'pathsChanged("a/**") || true'
    ])('finds nothing that can fail in %s', (source) => {
        const { fails, reads } = judged(source)

        expect([fails, reads]).toEqual([false, []])
    })

    it.each([
        ['release.nope == 1', 'never release.nope'],
        ['release["nope"] == 1', 'never release.nope'],
        ['release.tag.nope == 1', 'never release.tag.nope'],
        ['release.nope.deeper == 1', 'never release.nope'],
        ['has(release.nope.deeper)', 'never release.nope'],
        ['has(release.nope.deeper) && has(release.nope.deeper)', 'never release.nope'],
        ['!(release.nope == 1)', 'never release.nope'],
        ['release.nope == 1 && true', 'never release.nope'],
        ['release.nope == 1 || false', 'never release.nope'],
        ['release.nope == 1 ? true : true', 'never release.nope'],
        ['size(release.nope) > 0', 'never release.nope'],
        ['[release.nope].size() > 0', 'never release.nope'],
        ['release.tag.startsWith(release.nope)', 'never release.nope'],
        ['{"k": release.nope}["k"] == 1', 'never release.nope'],
        ['release.nope in ["a"]', 'never release.nope'],
        ['-release.nope < 0', 'never release.nope'],
        ['release.nope.exists(x, x == 1)', 'never release.nope'],
        ['pathsChanged("a/**")', 'never release.changedPaths']
    ])('says %s can never succeed', (source, read) => {
        expect(judged(source).fails).toBe(true)
        expect(told(judged(source))).toEqual([read])
    })

    it.each([
        ['release.fields.a == 1', ['sometimes release.fields.a']],
        ['release.fields["a"] == 1', ['sometimes release.fields.a']],
        ['environment.name == "x"', ['sometimes environment.name']],
        // Reading it fails before it can be compared.
        ['release.fields.a != null && release.fields.a == 1', ['sometimes release.fields.a']],
        // One of the two, and which is not known.
        [
            '(has(release.fields.a) || has(release.fields.b)) && release.fields.a == 1',
            ['sometimes release.fields.a']
        ],
        ['release.nope == 1 && release.tag == "v1"', ['never release.nope']],
        ['release.tag == "x" ? release.nope == 1 : true', ['never release.nope']],
        ['[1].exists(x, release.nope == x)', ['never release.nope']],
        ['release.flag || release.fields.a == 1', ['sometimes release.fields.a']],
        // `has()` of what is under a name fails without that name, so two of them do not vouch for it.
        ['has(release.fields.c.sub) && has(release.fields.c.sub)', ['sometimes release.fields.c']],
        ['has(release.fields.c.sub) && release.fields.c.sub == 1', ['sometimes release.fields.c']],
        // A comparison with null says nothing of a key that may be absent, nor on the wrong side.
        ['release.fields != null && release.fields.a == "x"', ['sometimes release.fields.a']],
        ['environment != null || environment.name == "x"', ['sometimes environment.name']],
        ['[1].map(x, release.flag, release.fields.a).size() > 0', ['sometimes release.fields.a']],
        // Two sides that each ask for what the other reads vouch for neither.
        [
            '(release.fields.a == "a" ? has(release.fields.b) : has(release.fields.b)) && (release.fields.b == "a" ? has(release.fields.a) : has(release.fields.a))',
            ['sometimes release.fields.a', 'sometimes release.fields.b']
        ],
        ['has(release.fields.c.sub) && release.fields.c == 1', ['sometimes release.fields.c']]
    ])('says %s can fail, though not that it must', (source, reads) => {
        expect(judged(source).fails).toBe(false)
        expect(told(judged(source))).toEqual(reads)
    })

    it.each([
        'has(release.fields.a) && release.fields.a == 1',
        'release.fields.a == 1 && has(release.fields.a)',
        '!has(release.fields.a) || release.fields.a == 1',
        'release.fields.a == 1 || !has(release.fields.a)',
        'has(release.fields.a) ? release.fields.a == 1 : false',
        '!has(release.fields.a) ? false : release.fields.a == 1',
        '"a" in release.fields && release.fields.a == 1',
        'has(release.fields.a) && has(release.fields.b) && release.fields.a == release.fields.b',
        '!(release.flag || !has(release.fields.b)) && release.fields.b == 1',
        'has(environment.name) && environment.name == "x"',
        // `!= null` rules out the null that was all that could keep a name under it away.
        'environment != null && environment.name == "x"',
        'null != environment && environment.name == "x"',
        'environment == null || environment.name == "x"',
        'environment == null ? false : environment.name == "x"',
        '!(environment == null) && "name" in environment',
        'release.fields.n != null && release.fields.n.name == "x"',
        // A name that is there has a holder that is no null.
        'has(environment.name) && environment.id == "x"',
        '!has(environment.name) || environment.id == "x"',
        // The transform of `map` runs only where its filter is true.
        '[1].map(x, has(release.fields.a), release.fields.a).size() > 0',
        // `has()` of what is under a null answers false; under an absent key it fails, as below.
        'has(release.fields.n.name) && release.fields.n.name == "x"',
        'has(release.fields.c) && has(release.fields.c.sub) && release.fields.c.sub == 1',
        '(has(release.fields.a) && release.flag) || (has(release.fields.a) && !release.flag) ? release.fields.a == 1 : true'
    ])('takes a guard at its word: %s', (source) => {
        const { fails, reads } = judged(source)

        expect([fails, reads]).toEqual([false, []])
    })

    it.each([
        ['has(release.nope)', ['asked never release.nope']],
        ['has(release.fields.nope) && release.fields.nope == 1', ['asked never release.fields.nope']],
        ['"nope" in release.fields && release.fields.nope == 1', ['asked never release.fields.nope']],
        // Two such guards do not make each other true.
        ['has(release.nope) && has(release.nope)', ['asked never release.nope']],
        ['"nope" in release.fields && has(release.fields.nope)', ['asked never release.fields.nope']]
    ])('says of %s that the guard is never true, and no more', (source, reads) => {
        expect(judged(source).fails).toBe(false)
        expect(told(judged(source))).toEqual(reads)
    })

    // `"dev" in actor.roles` asks a list for a member, which is no name a read could reach.
    it('tells the caller when a name is asked for with `in`', () => {
        const asked: string[] = []
        const judgement = walkNames(
            parseCel('"dev" in release.fields && has(release.nope)'),
            (path, length, by) => {
                if (by === 'map' || by === 'name') asked.push(`${by} ${path.slice(0, length).join('.')}`)

                return by === 'name' ? 'sometimes' : by === 'map' ? 'always' : presenceOf(path, length)
            }
        )

        expect(asked).toEqual(['map release.fields', 'name release.fields.dev'])
        expect(told(judgement)).toEqual(['asked never release.nope'])
    })

    // `in` fails where what it looks in holds null, which `has()` answers with false.
    it.each<[string, Presence, boolean, string[]]>([
        ['"name" in environment', 'sometimes', false, ['sometimes environment']],
        ['"name" in environment', 'never', true, ['never environment']],
        [
            '"nope" in environment',
            'sometimes',
            false,
            ['sometimes environment', 'asked never environment.nope']
        ],
        ['has(environment.name)', 'never', false, []]
    ])('says %s fails where its map is %s there', (source, map, fails, reads) => {
        const judgement = walkNames(parseCel(source), (path, length, by) =>
            by === 'map' ? map : presenceOf(path, length)
        )

        expect([judgement.fails, told(judgement)]).toEqual([fails, reads])
    })

    // Where a caller refuses every look at a fact, `has()` of it fails like a read.
    it.each([
        'has(release.hidden)',
        '"hidden" in release',
        'release.hidden == 1',
        'has(release.hidden) && release.hidden == 1'
    ])('lets no look at a refused name succeed: %s', (source) => {
        const judgement = walkNames(parseCel(source), (path, length, by) =>
            path[length - 1] === 'hidden' ? 'refused' : presenceOf(path, length, by)
        )

        expect(judgement.fails).toBe(true)
        expect(told(judgement)).toEqual(['never release.hidden'])
    })

    // `in` needs a map or a list, whether or not the key is written out.
    it.each([
        ['"x" in release.tag', true, ['never release.tag']],
        ['!("x" in release.tag)', true, ['never release.tag']],
        ['release.tag in release.commit.sha', true, ['never release.commit.sha']],
        ['release.flag || "x" in release.tag', false, ['never release.tag']],
        ['release.tag in environment', false, ['sometimes environment']]
    ])('says of %s whether it can ever be answered', (source, fails, reads) => {
        expect([judged(source).fails, told(judged(source))]).toEqual([fails, reads])
    })

    // `in` that answers has looked in something, which is then no null. The `in` itself may still fail.
    it.each([
        '"name" in environment ? environment.id == "x" : false',
        '[1].map(x, "name" in environment, environment.id).size() > 0',
        '[1].map(x, release.tag in environment, environment.id).size() > 0'
    ])('says only of the `in` that it may fail: %s', (source) => {
        expect(told(judged(source))).toEqual(['sometimes environment'])
    })

    it('keeps what a guard rules out from mattering to the rest', () => {
        const judgement = judged('has(release.fields.nope) || release.nope == 1')

        expect(judgement.fails).toBe(true)
        expect(told(judgement).sort()).toEqual(['asked never release.fields.nope', 'never release.nope'])
    })

    it('leaves what does not compile to the compiler', () => {
        for (const source of ['release.nope ==', 'actor.nope == 1', 'x'.repeat(3000)]) {
            expect(judged(source)).toEqual({ fails: false, canBeTrue: true, reads: [] })
        }
    })

    it.each([
        'mystery(release.nope)',
        'release.nope.mystery()',
        'release.tag.mystery(release.nope)',
        // A lazy one may never evaluate what it is given.
        'release.tag.orValue(release.nope) == 1'
    ])('never says a call it does not know must fail: %s', (source) => {
        const judgement = walkNames(parseCel(source), presenceOf)

        expect(judgement.fails).toBe(false)
        expect(told(judgement)).toEqual(['never release.nope'])
    })

    it('never says of a node it does not know that it must fail', () => {
        const unknown = { op: '??', args: [parseCel('release.nope')], start: 0, end: 0 }

        expect(walkNames(unknown as never, presenceOf).fails).toBe(false)
    })

    // A function the library or Grant adds is "can be anything" until it is known to evaluate all it is
    // given: one missing name, in each place in turn, must never be called certain when a call succeeds.
    it('is right about every function the environment registers', () => {
        const activation = { release: { tag: 'v1', fields: {} }, now: new Date(0) }
        const wrong: string[] = []
        const reached = new Set<string>()

        for (const { name, receiverType, params } of celDefinitions('rule.when').functions) {
            const places = params.length + (receiverType ? 1 : 0)

            for (let missing = -1; missing < places; missing++) {
                const [first, ...rest] = Array.from({ length: places }, (_, place) =>
                    place === missing ? 'release.nope' : 'release.tag'
                )
                const args = receiverType ? rest : [first, ...rest]
                const call = receiverType ? `${first}.${name}(${args})` : `${name}(${args})`
                // Alone, or in a list where it does not return a bool; the macros want a variable.
                const written = [
                    call,
                    `[${call}].size() > 0`,
                    `${first}.${name}(k, true)`,
                    `[1].${name}(k, ${args[0]} == "v1")`,
                    `[${first}.${name}(k, true)].size() > 0`,
                    `[[1].${name}(k, ${args[0]} == "v1")].size() > 0`
                ]

                for (const source of written) {
                    const { program } = compileCel(source, 'rule.when')

                    if (!program) continue

                    reached.add(name)
                    const failed = evaluateCel(program, activation).error !== undefined

                    if (judged(source).fails && !failed) wrong.push(source)
                    if (!source.includes('nope') && judged(source).reads.length > 0) wrong.push(source)
                }
            }
        }

        const refused = [
            'type',
            'bind',
            'none',
            'of',
            'grant_re2_matches',
            'grant_paths_changed',
            'grant_join'
        ]
        const unreached = celDefinitions('rule.when')
            .functions.map(({ name }) => name)
            .filter((name) => !reached.has(name) && !refused.includes(name))

        expect(wrong).toEqual([])
        expect(unreached).toEqual([])
    })
})

describe('what the walk costs', () => {
    const chain = (guards: number) =>
        Array.from(
            { length: guards },
            (_, at) => `has(release.fields.f${at}) && release.fields.f${at} == 1`
        ).join(' && ')

    /** How often any node of the expression is looked at, and how often a name is asked about. */
    function cost(source: string) {
        let looks = 0
        let asked = 0
        const counted = (value: unknown): unknown => {
            if (Array.isArray(value)) return value.map(counted)
            if (typeof value !== 'object' || value === null || !('op' in value)) return value

            const node = value as { op: string; args: unknown }
            const args = counted(node.args)

            return {
                args,
                get op() {
                    looks += 1
                    return node.op
                }
            }
        }

        walkNames(counted(parseCel(source)) as never, (path, length) => {
            asked += 1
            return presenceOf(path, length)
        })

        return { looks, asked }
    }

    // Counted, not timed: guard facts copied at each link of a chain would grow with its square.
    it('grows with the expression, not with its square', () => {
        const [small, large] = [cost(chain(20)), cost(chain(40))]

        expect(small.looks).toBeGreaterThan(0)
        // Twice the links, about twice the work: its square would be four times.
        expect(large.looks).toBeLessThan(small.looks * 2.5)
        expect(large.asked).toBeLessThan(small.asked * 2.5)
    })

    it.each([
        ['nots', `${'!'.repeat(498)}true`],
        ['a chain of &&', Array(240).fill('true').join('&&')],
        [
            'a chain of ||',
            Array(240)
                .fill('has(release.tag)')
                .join('||')
                .slice(0, 1990)
                .replace(/\|\|[^|]*$/, '')
        ],
        ['choices', `${'release.flag ? true : '.repeat(80)}release.nope == 1`],
        ['members', `release${'.a'.repeat(240)} == 1`]
    ])('takes a deep expression without running out of stack: %s', (_name, source) => {
        expect(compileCel(source, 'rule.when').issues).toEqual([])
        expect(() => judged(source)).not.toThrow()
    })
})

/** A small seeded generator (mulberry32), so that a failure can be run again. */
function random(seed: number) {
    let state = seed

    return (below: number) => {
        state = (state + 0x6d2b79f5) | 0
        let t = Math.imul(state ^ (state >>> 15), 1 | state)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t

        return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * below)
    }
}

const VALUES = [
    'release.tag',
    'release.flag',
    'release.fields.a',
    'release.fields.b',
    'release.fields["a"]',
    'release.fields.nope',
    'release.fields.a.deeper',
    'release.nope',
    'release.nope.deeper',
    'release.fields.c.sub',
    'release.fields.n.name',
    'environment.name',
    'environment.id'
]

function expression(pick: (below: number) => number, depth: number): string {
    const value = () => VALUES[pick(VALUES.length)] as string
    const named = () => value().replace('["a"]', '.a')
    const inner = () => expression(pick, depth - 1)
    const atoms = [
        () => 'true',
        () => 'false',
        () => 'release.flag',
        () => 'environment == null',
        () => `has(${named()})`,
        () => `has(${named()})`,
        () => `has(${['environment.name', 'release.commit.sha', 'release.nope.deeper'][pick(3)]})`,
        () => `has(${['release.fields.c', 'release.fields.c.sub', 'release.fields.n.name'][pick(3)]})`,
        () => 'release.fields.n == null',
        () => `${['environment', 'release.fields.n', 'release.fields'][pick(3)]} != null`,
        () => `${['release.tag', 'release.fields.a', 'release.fields.c'][pick(3)]} in release.fields`,
        () => `"name" in ${['release.tag', 'release.fields.a', 'release.fields.c'][pick(3)]}`,
        () => `"name" in ${['environment', 'release.fields.n'][pick(2)]}`,
        () => `"sha" in release.commit`,
        () => `${value()} == ${value()}`,
        () => `"${['a', 'b', 'nope'][pick(3)]}" in release.fields`,
        () => `${value()} == "a"`,
        () => `${value()} != null`,
        () => `size(${value()}) > 0`,
        () => `${value()}.startsWith("a")`,
        () => `${value()} in ["a", "b"]`
    ]
    const wholes = [
        () => `!(${inner()})`,
        () => `(${inner()}) && (${inner()})`,
        () => `(${inner()}) && (${inner()})`,
        () => `(${inner()}) || (${inner()})`,
        () => `(${inner()}) || (${inner()})`,
        () => `(${inner()}) ? (${inner()}) : (${inner()})`,
        () => `[1, 2].exists(x, ${inner()})`,
        () => `release.fields.all(k, ${inner()})`,
        () => `((${inner()}) ? ${value()} : ${value()}) == "a"`,
        () => `bool(dyn(${inner()}))`,
        () => `[].all(x, ${inner()})`,
        () => `[1].map(x, ${inner()}, ${value()}).size() > 0`,
        () => {
            const asked = `has(${named()})`

            return `(${inner()}) ? ${asked} : ${asked}`
        },
        () => `[${value()}, ${inner()}].size() > 0`,
        () => `(${inner()}) == (${inner()})`
    ]
    const from = depth === 0 || pick(4) === 0 ? atoms : wholes

    return (from[pick(from.length)] as () => string)()
}

/** Every way the names a run may be without can stand. */
const ACTIVATIONS = [undefined, 'a', 'zz']
    .flatMap((a) =>
        [undefined, 'b'].flatMap((b) =>
            [undefined, { sub: 'a' }].flatMap((c) =>
                [null, { name: 'a' }].map((n) => ({
                    ...(a !== undefined && { a }),
                    ...(b !== undefined && { b }),
                    ...(c !== undefined && { c }),
                    n
                }))
            )
        )
    )
    .flatMap((fields) =>
        [null, { name: 'a', id: 'b' }].flatMap((environment) =>
            [true, false].map((flag) => ({
                release: { tag: 'a', flag, fields, commit: { sha: 'a' } },
                environment,
                now: new Date(0)
            }))
        )
    )

/** The code of an evaluation's error, with `in` on what is no map told apart from other wrong types. */
const failure = (program: CompiledProgram, activation: Record<string, unknown>) => {
    const { error } = evaluateCel(program, activation)

    return error && /^no such overload: \S+ in /.test(error.message) ? 'no map' : error?.code
}
/** Whether some activation fails for want of a name, or for want of a map to look in. */
const unnamed = (codes: (string | undefined)[]) => codes.includes('EXP-200') || codes.includes('no map')

// Every pair of sides that each ask for the name the other reads: where one side's facts could vouch for
// the other's failing read, and the other's for its.
describe('judgeNames against evaluateCel, on two sides that could vouch for each other', () => {
    const sides = (x: string, y: string) => [
        `(${x} == "a" ? has(${y}) : has(${y}))`,
        `(${x} == "a" ? has(${y}) : !has(${y}))`,
        `(${x} == "a" ? !has(${y}) : has(${y}))`,
        `(${x} == "a" ? has(${y}) : false)`,
        `(${x} == "a" || has(${y}))`,
        `(${x} == "a" && has(${y}))`,
        `(has(${y}) && ${x} == "a")`,
        `(has(${y}) ? ${x} == "a" : has(${y}))`,
        `(release.flag ? has(${y}) && ${x} == "a" : has(${y}) && ${x} != "a")`
    ]
    const [a, b] = ['release.fields.a', 'release.fields.b'] as const
    const cases = sides(a, b)
        .flatMap((one) =>
            sides(b, a).flatMap((other) =>
                ['&&', '||'].flatMap((and) => [
                    `${one} ${and} ${other}`,
                    `!${one} ${and} ${other}`,
                    `!(${one} ${and} ${other})`
                ])
            )
        )
        .map((source) => {
            const { program } = compileCel(source, 'rule.when')
            if (!program) throw new Error(source)
            const codes = ACTIVATIONS.map((activation) => failure(program, activation))

            return { source, codes, judgement: judged(source) }
        })

    it('says something wherever one of them fails, and never that one must that does not', () => {
        const silent = cases.filter(
            ({ codes, judgement }) => unnamed(codes) && !judgement.reads.some(({ asked }) => !asked)
        )
        const wrong = cases.filter(({ judgement, codes }) => judgement.fails && codes.includes(undefined))

        expect(silent.map(({ source }) => source).slice(0, 5)).toEqual([])
        expect(wrong.map(({ source }) => source).slice(0, 5)).toEqual([])
    })
})

describe('judgeNames against evaluateCel, on generated expressions', () => {
    const pick = random(20261225)
    const cases = Array.from({ length: 4000 }, () => expression(pick, 3)).flatMap((source) => {
        const { program } = compileCel(source, 'rule.when')

        if (!program) return []

        const codes = ACTIVATIONS.map((activation) => failure(program, activation))

        return [{ source, codes, judgement: judged(source) }]
    })

    it('has expressions enough of each kind', () => {
        expect(cases.length).toBeGreaterThan(2500)
        expect(cases.filter(({ judgement }) => judgement.fails).length).toBeGreaterThan(200)
        expect(cases.filter(({ codes }) => codes.every((code) => code === undefined)).length).toBeGreaterThan(
            200
        )
    })

    it('never says one must fail that some activation evaluates', () => {
        const wrong = cases.filter(({ judgement, codes }) => judgement.fails && codes.includes(undefined))

        expect(wrong.map(({ source }) => source).slice(0, 5)).toEqual([])
    })

    it('names a read wherever some activation fails for want of a name', () => {
        const missed = cases.filter(
            ({ judgement, codes }) => unnamed(codes) && !judgement.reads.some(({ asked }) => !asked)
        )

        expect(missed.map(({ source }) => source).slice(0, 5)).toEqual([])
    })
})
