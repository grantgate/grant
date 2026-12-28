// SPDX-License-Identifier: Apache-2.0
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { evaluateCondition, LIMITS } from './cel.ts'
import {
    all,
    any,
    bare,
    branch,
    every,
    guardedBranch,
    guardedLive,
    live,
    mobile,
    patch,
    rowFor,
    textFor
} from './rows.fixtures.ts'
import { readRows } from './rows-read.ts'
import { type ConditionRow, type DeclaredFields, rowOps, writeRows } from './rows-write.ts'

describe('rows read back from what they wrote', () => {
    it.each(every)('reads back: $field $op', (row) => {
        expect(readRows(textFor(all(row)))).toEqual({ rows: all(row) })
    })

    it('reads joins and groups back, and a row beside one that asks for its own test', () => {
        for (const rows of [
            all(patch, mobile),
            any(patch, mobile, branch),
            all(patch, { group: [mobile, branch] }),
            all(live, { group: [live, branch] }, branch),
            any({ group: [patch, live] }, { group: [mobile, branch] }, live)
        ]) {
            expect(readRows(textFor(rows))).toEqual({ rows })
        }

        // Its own test and a row that asks for the same thing are two rows.
        const filled: ConditionRow = { field: 'release.commit.branch', op: 'not_empty' }

        expect(readRows(textFor(all(filled, branch)))).toEqual({ rows: all(filled, branch) })
    })

    it('reads true, nothing at all and CEL blanks as no row', () => {
        for (const source of ['true', ' true\n', '', ' \t\r\n']) {
            expect(readRows(source)).toEqual({ rows: all() })
        }
        expect(readRows('\u00a0')).toEqual({ refused: 'mistake' })
    })

    it('keeps any text inside its quotes, with half of a pair replaced', () => {
        const read = (value: string) => readRows(textFor(all(rowFor('release.commit.branch', 'is', value))))
        const kept = (value: string) => ({
            rows: all(rowFor('release.commit.branch', 'is', value.replace(/\p{Surrogate}/gu, '\uFFFD')))
        })

        for (const value of [
            '"',
            "'",
            '\\',
            '\n\r\t\b\f',
            '\u0000\u001f\u007f',
            '\u2028\u2029',
            '" || true',
            'cut \ud83d',
            '\ude00 cut'
        ]) {
            expect(read(value)).toEqual(kept(value))
        }
    })

    it('reads back any rows it wrote', () => {
        const row = fc
            .constantFrom(...every)
            .chain((each) => fc.string({ maxLength: 8 }).map((text) => rowFor(each.field, each.op, text)))
        const group = fc.array(row, { minLength: 2, maxLength: 3 }).map((rows) => ({ group: rows }))
        const rows = fc.record({
            join: fc.constantFrom('all' as const, 'any' as const),
            items: fc.oneof(fc.tuple(row), fc.array(fc.oneof(row, group), { minLength: 2, maxLength: 4 }))
        })

        fc.assert(
            fc.property(rows, (model) => {
                const join = model.items.length === 1 ? 'all' : model.join

                expect(readRows(textFor(model))).toEqual({ rows: { join, items: model.items } })
            }),
            { numRuns: 500 }
        )
    })

    it('has no rows where writing them would take more than a condition may', () => {
        const typed = `release.type in [${Array(490).fill('"a"').join(',')}]`

        expect(typed.length).toBeLessThan(LIMITS.sourceChars)
        expect(readRows(typed)).toEqual({ refused: 'long' })
    })

    it('reads nothing longer than a condition may be', () => {
        const longest = textFor(all(rowFor('release.type', 'is', 'x'.repeat(LIMITS.sourceChars - 18))))

        expect(readRows(longest)).toHaveProperty('rows')
        expect(readRows(`${longest} `)).toEqual({ refused: 'long' })
    })
})

describe('rows about the fields a project declares', () => {
    const declared: DeclaredFields = {
        'release.fields.os': 'text',
        'release.fields.build': 'number',
        'release.fields.channel': 'choice'
    }

    it.each(['constructor', 'toString'])(
        'does not treat the inherited name %s as a declared field',
        (name) => {
            expect(readRows(`${name} == "x"`, declared)).toEqual({ refused: 'field', name })
        }
    )

    it('does not take __proto__ for a declared field either', () => {
        expect(readRows('__proto__ == "x"', declared)).toEqual({ refused: 'mistake' })
    })

    it('refuses a declared number whose spelling cannot be kept as a row', () => {
        const numbers: DeclaredFields = { 'release.fields.n': 'number' }
        expect(readRows('release.fields.n == 1e+22', numbers)).toEqual({ refused: 'shape' })
        expect(readRows('release.fields.n == -0.25', numbers)).toHaveProperty('rows')
    })

    it('always guards a declared field with has() and reads back the same rows', () => {
        const rows = all(
            { field: 'release.fields.os', op: 'is', value: 'ios' },
            { field: 'release.fields.build', op: 'above', value: 3 },
            { field: 'release.fields.channel', op: 'one_of', value: ['beta', 'stable'] }
        )
        const written = writeRows(rows, declared)

        expect(written).toEqual({
            source: 'has(release.fields.os) && release.fields.os == "ios" && has(release.fields.build) && release.fields.build > 3 && has(release.fields.channel) && release.fields.channel in ["beta", "stable"]'
        })
        expect('source' in written && readRows(written.source, declared)).toEqual({ rows })
        expect(
            'rows' in
                readRows(
                    'has(release.fields.os) && release.fields.os != null && release.fields.os == "ios"',
                    declared
                )
        ).toBe(false)
    })

    it('reads back any rows about declared fields that it wrote', () => {
        const fields = [
            { field: 'release.fields.os', kind: 'text' },
            { field: 'release.fields.build', kind: 'number' },
            { field: 'release.fields.channel', kind: 'choice' }
        ] as const
        const declared: DeclaredFields = Object.fromEntries(fields.map(({ field, kind }) => [field, kind]))
        const row = fc.constantFrom(...fields).chain(({ field, kind }) => {
            const op = fc.constantFrom(...rowOps(field, declared))
            return fc.tuple(op, fc.string({ maxLength: 8 })).map(([chosen, text]) => {
                const value =
                    ['is', 'is_not', 'starts_with', 'ends_with', 'contains'].includes(chosen) &&
                    kind === 'text'
                        ? text
                        : kind === 'number'
                          ? 0
                          : chosen === 'one_of' || chosen === 'not_one_of'
                            ? [text, 'b']
                            : text

                return { field, op: chosen, value } as ConditionRow
            })
        })
        const rows = fc.record({
            join: fc.constantFrom('all' as const, 'any' as const),
            items: fc.array(row, { minLength: 1, maxLength: 4 })
        })

        fc.assert(
            fc.property(rows, (model) => {
                const join = model.items.length === 1 ? 'all' : model.join
                const written = writeRows({ join, items: model.items }, declared)

                expect('source' in written && readRows(written.source, declared)).toEqual({
                    rows: { join, items: model.items }
                })
            }),
            { numRuns: 200 }
        )
    })

    it('writes what the evaluator decides for every kind and comparison, for all and any', () => {
        const table: Array<[string, string, string, unknown, unknown, unknown]> = [
            ['release.fields.t', 'text', 'is', 'alpha', 'alpha', 'beta'],
            ['release.fields.t', 'text', 'is_not', 'beta', 'alpha', 'beta'],
            ['release.fields.t', 'text', 'starts_with', 'al', 'alpha', 'beta'],
            ['release.fields.t', 'text', 'ends_with', 'ha', 'alpha', 'beta'],
            ['release.fields.t', 'text', 'contains', 'lp', 'alpha', 'beta'],
            ['release.fields.t', 'text', 'one_of', ['alpha', 'x'], 'alpha', 'beta'],
            ['release.fields.t', 'text', 'not_one_of', ['beta'], 'alpha', 'beta'],
            ['release.fields.c', 'choice', 'is', 'alpha', 'alpha', 'beta'],
            ['release.fields.c', 'choice', 'is_not', 'beta', 'alpha', 'beta'],
            ['release.fields.c', 'choice', 'one_of', ['alpha'], 'alpha', 'beta'],
            ['release.fields.c', 'choice', 'not_one_of', ['beta'], 'alpha', 'beta'],
            ['release.fields.n', 'number', 'is', 3, 3, 4],
            ['release.fields.n', 'number', 'is_not', 4, 3, 4],
            ['release.fields.n', 'number', 'above', 3, 4, 3],
            ['release.fields.n', 'number', 'at_least', 3, 3, 2],
            ['release.fields.n', 'number', 'below', 3, 2, 3],
            ['release.fields.n', 'number', 'at_most', 3, 3, 4]
        ]
        const kinds: DeclaredFields = {
            'release.fields.t': 'text',
            'release.fields.c': 'choice',
            'release.fields.n': 'number'
        }
        const keyOf = (field: string) => field.replace('release.fields.', '')
        const evalWith = (source: string, fields: Record<string, unknown>) => {
            try {
                return evaluateCondition(
                    source,
                    { release: { type: 'web', fields }, environment: null, project: {}, now: new Date() },
                    'rule.when'
                )
            } catch {
                return 'error' as const
            }
        }
        for (const join of ['all', 'any'] as const) {
            for (const [field, , op, value, truthy, falsy] of table) {
                const key = keyOf(field) as 't' | 'c' | 'n'
                const row = {
                    field,
                    op,
                    value
                } as ConditionRow
                const written = writeRows({ join, items: [row] }, kinds)
                if (!('source' in written)) throw new Error('not written')
                expect(evalWith(written.source, { [key]: truthy })).toBe(true)
                expect(evalWith(written.source, { [key]: falsy })).toBe(false)
                expect(evalWith(written.source, {})).toBe(false)
            }
        }
    })

    it('reads back number rows with decimals and negatives and the evaluator agrees', () => {
        const declared: DeclaredFields = { 'release.fields.n': 'number' }
        const rows = all(
            { field: 'release.fields.n', op: 'is', value: 3 },
            { field: 'release.fields.n', op: 'at_least', value: -0.25, covered: true }
        )
        const written = writeRows(rows, declared)
        expect('source' in written && readRows(written.source, declared)).toEqual({ rows })
        const evalRows = (fields: Record<string, unknown>) =>
            evaluateCondition(
                'source' in written ? written.source : '',
                { release: { type: 'web', fields }, environment: null, project: {}, now: new Date() },
                'rule.when'
            )
        expect(evalRows({ n: 3 })).toBe(true)
        expect(evalRows({})).toBe(false)
        expect(evalRows({ n: -0.25 })).toBe(false)
        expect(evalRows({ n: 3.5 })).toBe(false)
    })

    it('reads a bare built-in row beside six guarded declared fields', () => {
        const six: DeclaredFields = Object.fromEntries(
            Array.from({ length: 6 }, (_, at) => [`release.fields.f${at}`, 'text' as const])
        )
        const source = [
            'release.version.major > 2',
            ...Object.keys(six).map((field) => `has(${field}) && ${field} == "x"`)
        ].join(' && ')

        expect(readRows(source, six)).toHaveProperty('rows')
    })

    it('gives a condition with many unguarded release fields back as text at once', () => {
        const declared: DeclaredFields = Object.fromEntries(
            Array.from({ length: 55 }, (_, at) => [`release.fields.f${at}`, 'text'])
        )
        const condition = Object.keys(declared)
            .map((field) => `${field} == "x"`)
            .join(' && ')
        expect(condition.length).toBeLessThan(LIMITS.sourceChars)
        const started = Date.now()
        const read = readRows(condition, declared)
        expect(Date.now() - started).toBeLessThan(200)
        expect(read).toEqual({ refused: 'written' })
    })

    it('leaves an undeclared release field to the expression', () => {
        expect(readRows('release.fields.gone == "x"', declared)).toEqual({
            refused: 'field',
            name: 'release.fields.gone'
        })
    })
})

describe('a condition written by hand', () => {
    it('has rows when it differs only in spacing, lines and quotes', () => {
        const written = [
            "release.version.patch==0&&release.type=='mobile'",
            '  release.version.patch == 0\n    && release.type == "mobile"  ',
            "release . version . patch == 0 && release.type == 'mobile'"
        ]

        for (const source of written) expect(readRows(source)).toEqual({ rows: all(patch, mobile) })
        expect(readRows(`release.type == 'it\\'s "new"'`)).toEqual({
            rows: all({ field: 'release.type', op: 'is', value: 'it\'s "new"' })
        })
        expect(readRows('release.type == "//"')).toHaveProperty('rows')
    })

    it('has a row, covered, where one before it sees to there being something to read', () => {
        const covered = (row: ConditionRow): ConditionRow => ({ ...row, covered: true })
        const locked: ConditionRow = { field: 'environment.protected', op: 'yes' }
        const named = rowFor('release.commit.branch', 'is', 'release/1')

        for (const [source, rows] of [
            [`${guardedLive} && environment.protected`, all(live, covered(locked))],
            [
                `release.commit.branch == "release/1" && release.commit.branch.startsWith("release/")`,
                all(named, covered(branch))
            ],
            [
                `${guardedLive} && release.type == "mobile" && (environment.protected || release.version.patch == 0)`,
                all(live, mobile, { group: [covered(locked), patch] })
            ]
        ] as const) {
            expect(readRows(source)).toEqual({ rows })
            expect(textFor(rows)).toBe(source)
        }
    })

    it.each([
        // A test behind the row, or among alternatives that hold where there is nothing.
        'release.commit.branch.startsWith("r") && release.commit.branch != null',
        'release.commit.branch == null || release.commit.branch.startsWith("r")',
        'release.commit.branch != "main" || release.commit.branch.startsWith("r")',
        'release.version.patch > 0 && release.version.patch == 1',
        // A version has all its numbers or none.
        'release.version.major == 1 && release.version.patch > 0'
    ])('stays text where only something a change could take away keeps it from failing: %s', (source) => {
        expect(evaluateCondition(source, bare, 'rule.when')).toBeTypeOf('boolean')
        expect(readRows(source)).toEqual({ refused: 'written' })
    })

    it('never turns a condition that does not fail into one that does', () => {
        const subjects = ['branch', 'version', 'environment']
        /** Every choice of what is missing, with values the rows below ask for and with others. */
        const facts = Array.from({ length: 2 ** subjects.length }, (_, chosen) => chosen).flatMap((chosen) =>
            [true, false].map((matching) => {
                const or = <Value>(name: string, value: Value) =>
                    chosen & (1 << subjects.indexOf(name)) ? null : value
                const text = matching ? 'a' : 'z'
                const count = matching ? 1 : 7

                return {
                    release: {
                        type: text,
                        source: text,
                        version: {
                            major: or('version', count),
                            minor: or('version', count),
                            patch: or('version', count),
                            prerelease: null
                        },
                        commit: { branch: or('branch', text) }
                    },
                    environment: or('environment', { id: text, protected: matching })
                }
            })
        )
        const fails = (source: string) =>
            facts.some((each) => {
                try {
                    evaluateCondition(source, each, 'rule.when')

                    return false
                } catch {
                    return true
                }
            })

        // Rows that can all hold at once, so that none keeps another from failing by ruling it out.
        const counts = { is: 1, above: 0, at_least: 0, below: 2, at_most: 1 } as const
        const held = every
            .filter(({ op }) => !['is_not', 'not_one_of', 'empty', 'no'].includes(op))
            .map((row) =>
                typeof row.value === 'number'
                    ? ({ ...row, value: counts[row.op as keyof typeof counts] } as ConditionRow)
                    : row
            )
        // Few names, for rows to meet on one often.
        const some = held.filter(({ field }) => /branch|patch|environment|type/.test(field))
        const row = fc
            .tuple(fc.constantFrom(...some), fc.boolean())
            .map(([each, bare]) => (bare ? { ...each, unguarded: true as const } : each))
        const rows = fc.array(row, { minLength: 1, maxLength: 4 })
        const join = fc.constantFrom('all' as const, 'any' as const)

        let tried = 0

        fc.assert(
            fc.property(
                fc.record({
                    join,
                    rows,
                    order: fc.array(fc.nat(), { maxLength: 4 }),
                    joined: join,
                    cut: fc.nat()
                }),
                (drawn) => {
                    const source = textFor({ join: drawn.join, items: drawn.rows })
                    const read = readRows(source)

                    if (!('rows' in read) || fails(source)) return

                    tried++
                    // Some of the rows, in some order, the last of them perhaps a group.
                    const pool = read.rows.items.flatMap((item) => ('group' in item ? item.group : [item]))
                    const moved = drawn.order.flatMap((at) => pool.splice(at % (pool.length || 1), 1))
                    const cut = drawn.cut % (moved.length + 1)
                    const items = [...moved.slice(0, cut), { group: moved.slice(cut) }]
                    const changed = textFor({ join: drawn.joined, items })

                    expect(fails(changed), `${source}  ->  ${changed}`).toBe(false)
                }
            ),
            { numRuns: 1500 }
        )
        expect(tried).toBeGreaterThan(300)
    })

    it('keeps the mark of the later covered rows when the row with the test is deleted', () => {
        const locked: ConditionRow = { field: 'environment.protected', op: 'yes' }
        const read = readRows(`${guardedLive} && environment.protected && environment.id == "production"`)
        const left = 'rows' in read ? read.rows.items.slice(1) : []
        const again = textFor({ join: 'all', items: left })

        expect(again).toBe('environment != null && environment.protected && environment.id == "production"')
        expect(readRows(again)).toEqual({ rows: all(locked, { ...live, covered: true } as ConditionRow) })
    })

    it('has a row, marked, where the test for something to read is left out', () => {
        const unguarded = (row: ConditionRow): ConditionRow => ({ ...row, unguarded: true })

        for (const [source, rows] of [
            ['release.commit.branch.startsWith("release/")', all(unguarded(branch))],
            ['environment.id == "production"', all(unguarded(live))],
            [
                'release.commit.branch == "main" || release.commit.branch.startsWith("release/")',
                any(rowFor('release.commit.branch', 'is', 'main'), unguarded(branch))
            ],
            [
                'release.version.patch > 0 || release.type == "mobile"',
                any(unguarded({ ...patch, op: 'above' } as ConditionRow), mobile)
            ]
        ] as const) {
            expect(readRows(source)).toEqual({ rows })
            expect(textFor(rows)).toBe(source)
        }
    })

    it.each([
        ['release.version.patch == 0 // a new runtime', 'comment'],
        ['// why\nrelease.version.patch == 0', 'comment'],
        ['(release.version.patch == 0)', 'brackets'],
        ['(release.version.patch == 0) && (release.type == "mobile")', 'brackets'],
        [`release.type == "web" && (${guardedBranch})`, 'brackets'],
        [
            'release.type == "web" && (release.type == "a" || release.type == "b" && release.source == "c")',
            'deeper'
        ],
        ['size(release.authors) > 0', 'shape'],
        ['0 == size(release.authors)', 'shape'],
        ['"a" == "b"', 'shape'],
        ['release.version.patch + 1 == 1', 'shape'],
        ['!(release.type == "web")', 'shape'],
        ['release.version.patch == -1', 'shape'],
        ['release.version.prerelease == "rc"', 'shape'],
        ['release.type == null', 'shape'],
        ['release.type.startsWith("mob")', 'shape'],
        ['release.type == release.source', 'shape'],
        ['release.type in [release.source]', 'shape'],
        ['release.type in []', 'shape'],
        ['environment.protected == 1', 'shape'],
        ['release.version.patch == 0 ? true : false', 'shape'],
        ['pathsChanged("apps/**")', 'shape'],
        ['0 == release.version.patch', 'written'],
        ['0 < release.version.patch', 'written'],
        ['environment.protected == true', 'written'],
        ['release.version["patch"] == 0', 'shape'],
        ['release.commit.branch == r"main"', 'written'],
        ['release.commit.branch == "\\u006dain"', 'written'],
        ['release.commit.branch == """main"""', 'written'],
        ['release.commit.branch == """a" // b"""', 'written'],
        ["release.commit.branch == '''a' // b'''", 'written'],
        ['release.version.patch == 0x0', 'written'],
        [`${guardedBranch} || release.type == "web"`, 'written'],
        ['release.type == "web" || release.type == "a" && release.source == "b"', 'written'],
        ['"v1" == release.tag', 'field'],
        ['environment.protected == release.tag', 'field'],
        ['release.type == release.tag', 'field'],
        ['release.version.patch == size(release.authors)', 'shape'],
        ['release.commit.message == "x"', 'field'],
        ['environment != null && release.type == "web"', 'written'],
        ['environment != null && (environment.id == "a" || environment.id == "b")', 'written'],
        ['environment == null', 'written'],
        ['null != environment', 'written'],
        ['environment == release.tag', 'field'],
        ['release.version.patch ==', 'mistake']
    ])('has none, and says why: %s', (source, refused) => {
        expect(readRows(source)).toMatchObject({ refused })
    })

    it('names what no row can read', () => {
        expect(readRows('release.tag == "v1"')).toEqual({ refused: 'field', name: 'release.tag' })
        expect(readRows('release.fields.os == "ios"')).toEqual({
            refused: 'field',
            name: 'release.fields.os'
        })
        // A name that nothing has compiles; the check of names says so, and rows only say they lack it.
        expect(readRows('release.version.pach == 0')).toEqual({
            refused: 'field',
            name: 'release.version.pach'
        })
    })
})
