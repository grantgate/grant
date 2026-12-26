// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { compileCel, conditionsOn, evaluateCel, evaluateCondition, LIMITS } from './cel.ts'
import type { ContextId } from './contexts.ts'

const must = <T>(value: T | undefined): T => {
    if (value === undefined) {
        throw new Error('expected a compiled program')
    }
    return value
}

const release = {
    tag: 'v1.4.0',
    type: 'hotfix',
    branch: 'release/1.4',
    changes: [{ title: 'Fix login', author: 'ann' }],
    authors: ['ann', 'bob'],
    changedPaths: ['apps/api/src/main.ts', 'docs/readme.md'],
    deployments: { 'pre-prod': { status: 'succeeded' } }
}
const activation = {
    release,
    project: { slug: 'acme-app', timezone: 'Asia/Bangkok' },
    environment: { key: 'production', protected: true },
    now: new Date('2026-12-07T03:00:00Z'),
    actor: { login: 'ann', roles: ['deployer'] },
    inputs: { percentage: 25 }
}

const run = (
    source: string,
    context: ContextId = 'rule.when',
    values: Record<string, unknown> = activation
) => {
    const { program, issues } = compileCel(source, context)
    if (!program) {
        return { issues }
    }
    const { value, error } = evaluateCel(program, values)
    return { value, error, issues }
}

const code = (source: string, context: ContextId = 'rule.when', values?: Record<string, unknown>) => {
    const result = run(source, context, values)
    return result.issues[0]?.code ?? result.error?.code
}

describe('compileCel and evaluateCel', () => {
    it.each([
        ['release.type == "hotfix"', true],
        ['release.tag.startsWith("v") && environment.protected', true],
        ['release.changes.size() > 0 && release.authors.exists(a, a == "bob")', true],
        ['release.deployments["pre-prod"].status == "succeeded"', true],
        ['has(release.notes) || release.branch.contains("release/")', true],
        ['release.tag.matches("^v[0-9]+\\\\.[0-9]+")', true],
        ['pathsChanged("apps/api/**")', true],
        ['pathsChanged("apps/web/**")', false],
        ['semverSatisfies(release.tag, "^1.2.0") && semverCompare(release.tag, "v2.0.0") < 0', true],
        ['semver(release.tag).minor == 4', true],
        ['release.branch.glob("release/*")', true],
        ['timeOfDay(now, project.timezone) >= "09:00" && timeOfDay(now, project.timezone) < "18:00"', true],
        ['"a-b-c".replace("-", "_") == "a_b_c"', true],
        ['now > timestamp("2026-01-01T00:00:00Z")', true],
        ['release.changes.filter(c, c.author == "ann").size() == 1', true],
        ['["ann", "bob"].all(a, release.changes.exists(c, c.author == a || a == "bob"))', true]
    ])('%s → %s', (source, expected) => {
        expect(run(source)).toMatchObject({ value: expected, issues: [] })
    })

    it('returns JSON values, not CEL internals, from non-boolean contexts', () => {
        expect(run('[release.authors.size(), 3]', 'input.default').value).toEqual([2, 3])
        expect(run('{"tag": release.tag}', 'input.default').value).toEqual({ tag: 'v1.4.0' })
    })

    it('reports the source range of compile errors as written', () => {
        const { issues } = compileCel('release.tag == actor.login', 'rule.when')
        expect(issues[0]).toMatchObject({ code: 'EXP-111', range: { start: 15, end: 20 } })
    })

    it('caches compiled programs', () => {
        expect(compileCel('release.tag == "x"', 'rule.when')).toBe(
            compileCel('release.tag == "x"', 'rule.when')
        )
    })
})

describe('the subset and per-context namespaces', () => {
    it.each([
        ['actor.login == "ann"', 'rule.when', 'EXP-111'],
        ['inputs.percentage > 10', 'action.visibleWhen', 'EXP-111'],
        ['run.id != ""', 'rule.when', 'EXP-111'],
        ['secrets.TOKEN == ""', 'executor.config', 'EXP-111'],
        ['unknown == 1', 'rule.when', 'EXP-110'],
        ['cel.bind(x, 1, x == 1)', 'rule.when', 'EXP-130'],
        ['type(release) == map', 'rule.when', 'EXP-130'],
        ['grant_re2_matches("a", "a")', 'rule.when', 'EXP-130'],
        ['grant_paths_changed([], "a")', 'rule.when', 'EXP-130'],
        // The library expands these whatever they are called on, and bind() doubles a list for no cost.
        ['release.bind(release, release + release, true)', 'rule.when', 'EXP-130'],
        ['release.tag.bind(release, release.tag + release.tag, true)', 'rule.when', 'EXP-130'],
        ['[1].bind(v, 2, v == 2)', 'rule.when', 'EXP-130'],
        ['release.tag.or("a") == "a"', 'rule.when', 'EXP-130'],
        ['release.tag.orValue("a") == "a"', 'rule.when', 'EXP-130'],
        ['[1].all(grant_release, pathsChanged("a"))', 'rule.when', 'EXP-130'],
        // The same names written as methods.
        ['release.tag.grant_re2_matches("a")', 'rule.when', 'EXP-130'],
        ['release.changes.grant_join() == ""', 'rule.when', 'EXP-130'],
        ['grant_release.pathsChanged("a")', 'rule.when', 'EXP-130'],
        ['release.tag.grant_anything()', 'rule.when', 'EXP-130'],
        ['release.?tag == "x"', 'rule.when', 'EXP-101'],
        ['release.tag ==', 'rule.when', 'EXP-101'],
        ['"abc', 'rule.when', 'EXP-102'],
        ['release.tag + 1 == 2', 'rule.when', 'EXP-121'],
        ['release.tag', 'rule.when', 'EXP-122'],
        ['1 + 1', 'action.visibleWhen', 'EXP-122'],
        ['release.tag.matches("(a")', 'rule.when', 'EXP-130'],
        ['release.branch.glob("[abc")', 'rule.when', 'EXP-403'],
        ['semverSatisfies(release.tag, ">=1 ||")', 'rule.when', 'EXP-402'],
        ['timeOfDay(now, "Mars/Olympus") == "x"', 'rule.when', 'EXP-404']
    ] as const)('%s in %s → %s', (source, context, expected) => {
        expect(code(source, context)).toBe(expected)
    })

    it('leaves a field of that name to the data it names', () => {
        const source = 'inputs.grant_type == "code"'

        expect(run(source, 'input.visibleWhen', { inputs: { grant_type: 'code' } }).value).toBe(true)
        expect(run(source, 'input.visibleWhen', { inputs: {} }).error?.message).toContain('grant_type')
    })

    it('allows actor and inputs where the context has them', () => {
        expect(run('actor.login == "ann" && inputs.percentage == 25', 'input.visibleWhen').value).toBe(true)
    })

    it('never passes namespaces the context does not allow, even if the caller does', () => {
        expect(run('has(release.tag)', 'field.default', activation).value).toBe(true)
        expect(code('actor.login', 'field.default')).toBe('EXP-111')
    })
})

describe('limits', () => {
    it('rejects long sources and large ASTs', () => {
        expect(code(`"${'a'.repeat(LIMITS.sourceChars)}" == ""`)).toBe('EXP-140')
        expect(code(Array.from({ length: 300 }, () => 'true').join('&&'))).toBe('EXP-141')
    })

    it('allows two nested comprehensions and rejects three', () => {
        expect(code('release.authors.all(a, a.size() > 0)')).toBeUndefined()
        expect(code('release.changes.all(c, c.title.size() > 0 && [1, 2].all(x, x > 0))')).toBeUndefined()
        expect(code('[1].all(a, [1].all(b, [1].all(c, true)))')).toBe('EXP-130')
    })

    it('bounds cost statically by the largest list each path can hold', () => {
        expect(
            compileCel('release.changedPaths.exists(p, p.startsWith("docs/"))', 'rule.when').program?.cost
        ).toBeLessThan(LIMITS.cost)
        expect(code('release.changes.all(c, release.authors.exists(a, c.author == a))')).toBe('EXP-142')
    })

    // Names that every object answers to: a bound read from a plain object by them made the cost NaN.
    it.each(['constructor', 'toString', 'valueOf', 'hasOwnProperty'])(
        'costs what a variable named %s goes over like any other',
        (name) => {
            const costOf = (variable: string) =>
                compileCel(`[release.authors].all(${variable}, ${variable}.all(y, y != ""))`, 'rule.when')
                    .program?.cost
            const long = `[release.authors, release.authors].all(${name}, ${name}.all(y, y.matches("^a{1,9}b{1,9}c{1,9}d{1,9}$")))`

            expect(costOf(name)).toBe(costOf('x'))
            expect(costOf(name)).toBeGreaterThan(100)
            // It was taken while its cost was no number, so a transfer only warns of it.
            const many = Array.from({ length: 12 }, () => 'release.authors').join(', ')
            const dear = long
                .replace('release.authors, release.authors', many)
                .replace('.matches(', '.lowerAscii().upperAscii().trim().matches(')

            expect(compileCel(dear, 'rule.when').issues).toMatchObject([
                { code: 'EXP-142', wasAllowed: true }
            ])
            expect(code(long.replace('.matches(', '.lowerAscii().upperAscii().trim().matches('))).toBe(
                code(
                    long
                        .replaceAll(name, 'x')
                        .replace('.matches(', '.lowerAscii().upperAscii().trim().matches(')
                )
            )
        }
    )

    // A variable may be called as a namespace is, and then goes over its own list.
    it('gives a variable none of the small bound of a path it is named after', () => {
        const body = Array.from({ length: 30 }, () => 'r != "a"').join(' && ')
        const borrowed = `[{"roles": release.changedPaths}].all(actor, actor.roles.all(r, ${body}))`
        const { issues } = compileCel(borrowed, 'rule.when')
        const tooDear = compileCel('release.changes.all(a, release.changes.all(b, a == b))', 'rule.when')

        expect(compileCel(`actor.roles.all(r, ${body})`, 'input.default').program).toBeDefined()
        expect(issues).toMatchObject([{ code: 'EXP-142', wasAllowed: true }])
        expect(tooDear.issues).toMatchObject([{ code: 'EXP-142' }])
        expect(tooDear.issues[0]).not.toHaveProperty('wasAllowed')
    })

    // Through a variable, whatever it is called, a list may be any of those whose size is known.
    it('counts a list reached through a variable as the longest it may be', () => {
        const body = 'p != "a" && p != "b" && p != "c"'
        const rebound = `[release].all(release, release.changedPaths.all(p, ${body}))`
        const renamed = `[release].all(r, r.changedPaths.all(p, ${body}))`

        expect(compileCel(rebound, 'rule.when').issues).toMatchObject([{ code: 'EXP-142' }])
        expect(compileCel(rebound, 'rule.when').issues[0]).not.toHaveProperty('wasAllowed')
        // Under another name it was counted as 100 long and published so: a transfer only warns of it.
        expect(compileCel(renamed, 'rule.when').issues).toMatchObject([{ code: 'EXP-142', wasAllowed: true }])
        expect(code('[release].all(r, r.changedPaths.all(p, p != "a"))')).toBeUndefined()
    })

    it('refuses lists longer than the static bound assumed', () => {
        const many = {
            ...activation,
            release: { ...release, authors: Array.from({ length: 101 }, () => 'x') }
        }
        expect(code('release.authors.size() > 0', 'rule.when', many)).toBe('EXP-203')
    })

    const long = 'x'.repeat(64 * 1024 + 1)
    const many = (length: number) => Array.from({ length }, () => 'x')

    it.each<[Record<string, unknown>, string]>([
        [{ tag: long }, '`release.tag` has 65537 characters'],
        [{ changes: [{ sha: 'a' }, { message: long }] }, '`release.changes.message` has 65537 characters'],
        [{ changes: many(251) }, '`release.changes` has 251 items'],
        [{ changes: [{ issues: many(1001) }] }, '`release.changes.issues` has 1001 items'],
        [{ fields: new Map([['notes', [long]]]) }, '`release.fields.notes` has 65537 characters']
    ])('says where the activation is past its bounds, however deep: %#', (held, said) => {
        const { program } = compileCel('release.tag == ""', 'rule.when')

        if (!program) throw new Error('did not compile')
        expect(evaluateCel(program, { release: held }).error).toMatchObject({
            code: 'EXP-203',
            message: expect.stringContaining(said)
        })
    })

    it('tells whoever words it that the value is at fault, and where it is', () => {
        const held = { release: { fields: { images: many(1001) } } }

        expect(() => evaluateCondition('release.tag == ""', held)).toThrowError(
            expect.objectContaining({ code: 'EXP-203', oversized: 'release.fields.images' })
        )
    })

    it('checks the bounds once for the conditions asked of one activation', () => {
        let walks = 0
        const held = new Proxy(
            { tag: 'v1' },
            {
                ownKeys: (target) => {
                    walks += 1
                    return Reflect.ownKeys(target)
                }
            }
        )
        const holds = conditionsOn({ release: held })

        expect([holds('release.tag == "v1"'), holds('release.tag == "v2"')]).toEqual([true, false])
        expect(walks).toBe(1)
        expect(() => holds('actor.login == "x"')).toThrowError(expect.objectContaining({ code: 'EXP-111' }))

        // Each of them is told what is past a bound.
        const past = conditionsOn({ release: { tag: long } })

        expect(() => past('release.tag == ""')).toThrow(/65537 characters/)
        expect(() => past('true')).toThrow(/65537 characters/)
    })

    it('records evaluation time', () => {
        const { program } = compileCel('release.tag == "v1.4.0"', 'rule.when')
        expect(evaluateCel(must(program), activation).ms).toBeGreaterThanOrEqual(0)
    })
})

describe('runtime errors', () => {
    it.each([
        ['1 / 0 == 1', 'EXP-201'],
        ['release.missing == 1', 'EXP-200'],
        ['release.authors[5] == "x"', 'EXP-202'],
        ['9223372036854775807 + 1 > 0', 'EXP-206'],
        ['semverCompare(release.branch, "1.0.0") == 0', 'EXP-401'],
        ['release.tag.matches(release.branch + "(")', 'EXP-130']
    ])('%s → %s', (source, expected) => {
        expect(code(source)).toBe(expected)
    })

    it('throws ExpressionError from evaluateCondition', () => {
        expect(evaluateCondition('release.type == "hotfix"', activation)).toBe(true)
        expect(() => evaluateCondition('release.missing', activation)).toThrow(/EXP|No such key/)
        expect(() => evaluateCondition('actor.login == "x"', activation)).toThrowError(
            expect.objectContaining({ code: 'EXP-111' })
        )
    })
})

describe('review regressions', () => {
    it('caps strings that replace() and join() can grow', () => {
        const grow = `"ab"${'.replace("", "ab")'.repeat(15)} == ""`
        expect(code(grow)).toBe('EXP-203')
        expect(
            code('release.tag.split("").join(release.tag.split("").join(release.tag)) == ""', 'rule.when', {
                release: { tag: 'x'.repeat(1000) }
            })
        ).toBe('EXP-203')
        expect(run('["a", "b"].join("-") == "a-b" && ["a"].join() == "a"').value).toBe(true)
    })

    it('replaces an empty string the way cel-go does', () => {
        expect(run('"abc".replace("", "-") == "-a-b-c-" && "".replace("", "-") == "-"').value).toBe(true)
    })

    it('refuses strings in the activation longer than the cap', () => {
        expect(code('release.tag == ""', 'rule.when', { release: { tag: 'x'.repeat(64 * 1024 + 1) } })).toBe(
            'EXP-203'
        )
    })

    it('costs pathsChanged() as a scan of every changed path', () => {
        expect(must(compileCel('pathsChanged("a/**")', 'rule.when').program).cost).toBeGreaterThan(1000)
        expect(code('release.changedPaths.exists(x, x == "zz" || pathsChanged("zz/**"))')).toBe('EXP-142')
    })

    it('explains that pathsChanged() needs the release', () => {
        const { issues } = compileCel('pathsChanged("a/**")', 'routing.when')
        expect(issues[0]).toMatchObject({ code: 'EXP-111', range: { start: 0, end: 20 } })
        expect(issues[0]?.message).toContain('pathsChanged')
    })
})
