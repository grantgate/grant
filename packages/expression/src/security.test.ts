// SPDX-License-Identifier: Apache-2.0
// ReDoS and injection corpora (.plan/07 §14). Patterns that take the JS RegExp engine seconds or
// minutes must finish quickly through RE2, whatever the input.
import { describe, expect, it } from 'vitest'
import { compileCel, evaluateCel } from './cel.ts'
import { ExpressionError } from './issues.ts'
import { render } from './template.ts'

const must = <T>(value: T | undefined): T => {
    if (value === undefined) {
        throw new Error('expected a compiled program')
    }
    return value
}

// The test runs on Node; the package's own types stay free of it.
type Vm = { runInNewContext(code: string, context: object, options: { timeout: number }): unknown }
const node = globalThis as unknown as { process: { getBuiltinModule(id: 'node:vm'): Vm } }
const vm = node.process.getBuiltinModule('node:vm')

/**
 * Runs `work`, cut off after ten seconds: far longer than RE2 takes on these inputs, and far shorter than a
 * backtracking engine does. A test timeout cannot stop a match that never yields, so without this such an
 * engine would hang the run instead of failing it.
 */
const cutOff = <T>(work: () => T) => vm.runInNewContext('work()', { work }, { timeout: 10_000 }) as T

const REDOS = [
    '(a+)+$',
    '(a|a)*$',
    '(a|aa)+$',
    '(.*a){12}$',
    '^(([a-z])+.)+[A-Z]([a-z])+$',
    '(\\w+\\s?)*$',
    '(x+x+)+y'
]

describe('ReDoS corpus', () => {
    it.each(REDOS)('%s finishes in linear time through matches()', (pattern) => {
        const { program, issues } = compileCel(`release.tag.matches(${JSON.stringify(pattern)})`, 'rule.when')
        expect(issues).toEqual([])

        // The pattern of x backtracks on a run of x, the others on a run of a.
        const letter = pattern.includes('x+') ? 'x' : 'a'

        for (const size of [1_000, 10_000]) {
            const tag = `${letter.repeat(size)}!`
            const { error } = cutOff(() => evaluateCel(must(program), { release: { tag } }))
            expect(error).toBeUndefined()
        }
    })

    it('routes matches() on any receiver through RE2, including inside comprehensions', () => {
        const { program } = compileCel('release.authors.exists(a, a.matches("(a+)+$"))', 'rule.when')
        const authors = [`${'a'.repeat(5_000)}!`]
        expect(cutOff(() => evaluateCel(must(program), { release: { authors } })).value).toBe(false)
    })

    it('routes matches() through RE2 however it is bracketed and laid out', () => {
        const { program } = compileCel(
            '((release.tag)) // ) .matches\r\n . matches ( "(a+)+$" )',
            'rule.when'
        )
        const tag = `${'a'.repeat(5_000)}!`
        expect(cutOff(() => evaluateCel(must(program), { release: { tag } })).value).toBe(false)
    })

    it('runs glob patterns through RE2 too', () => {
        const { program } = compileCel(`pathsChanged("${'**a'.repeat(20)}")`, 'rule.when')
        const changedPaths = [`${'a'.repeat(5_000)}!`]
        expect(cutOff(() => evaluateCel(must(program), { release: { changedPaths } })).value).toBe(false)
    })
})

describe('injection corpus', () => {
    const header = { context: 'executor.config', target: 'header', field: { secrets: true } } as const
    const card = { context: 'card', target: 'text' } as const
    const at = (value: string) => ({ release: { note: value }, project: {}, inputs: { value } })

    it.each(['a\r\nX-Injected: 1', 'a\nb', 'a\rb', 'a\u0000b', 'a\u001bb', 'a\u007fb'])(
        'refuses %j in a header',
        (value) => {
            expect(render('x {{ inputs.value }}', at(value), header).error?.code).toBe('TPL-130')
        }
    )

    it.each(['{{ secrets.TOKEN }}', '\\{{ project.slug }}', '{{ actor.login | json }}'])(
        'never renders template syntax inside a value: %s',
        (value) => {
            expect(render('{{ release.note }}', at(value), card).value).toBe(value)
            expect(
                render('{{ inputs.value }}', at(value), { context: 'mapping', target: 'body-json' }).value
            ).toBe(value)
        }
    )

    it.each(['<!channel>', '<script>alert(1)</script>', '*bold* _x_ `code`', '@here'])(
        'passes chat and HTML markup through as plain text for the card renderer to escape: %s',
        (value) => {
            expect(render('{{ release.note }}', at(value), card).value).toBe(value)
        }
    )

    it('cannot add keys or break quotes in a JSON body', () => {
        const value = '", "admin": true, "x": "'
        const body = render({ reason: '{{ inputs.value }}' }, at(value), {
            context: 'mapping',
            target: 'body-json'
        }).value
        expect(body).toEqual({ reason: value })
        expect(JSON.parse(JSON.stringify(body))).not.toHaveProperty('admin')
    })

    it.each(['__proto__', 'constructor', 'prototype'])('cannot reach %s', (key) => {
        expect(render(`{{ release.${key} }}`, at('x'), card).error?.code).toBe('TPL-102')
        expect(render(`{{ release["${key}"] }}`, at('x'), card).error?.code).toBe('TPL-102')
    })

    it('does not pollute prototypes through config keys', () => {
        const node = JSON.parse('{"__proto__": {"polluted": "{{ release.note }}"}}')
        const value = render(node, at('x'), { context: 'mapping', target: 'body-json' }).value as object
        expect(({} as Record<string, unknown>).polluted).toBeUndefined()
        expect(Object.hasOwn(value, '__proto__')).toBe(true)
    })

    it('handles very long values without blowing limits silently', () => {
        const value = 'x'.repeat(300 * 1024)
        expect(
            render('{{ inputs.value }}', at(value), { context: 'mapping', target: 'body-json' }).error?.code
        ).toBe('TPL-132')
    })
})

// The library reads a member name straight off a time or a duration, its prototype included.
describe('prototypes', () => {
    const run = (source: string, name = 'a') => {
        const { program, issues } = compileCel(source, 'input.default')

        if (!program) return issues[0]?.code

        const { value, error } = evaluateCel(program, {
            release: { key: '__proto__', name, at: new Date(0), fields: { a: 1 }, list: ['x'], i: 0 },
            now: new Date(0)
        })

        return error?.code ?? value
    }

    it.each([
        'now.__proto__',
        'now["__proto__"]',
        'release.at.__proto__ == null',
        'duration("1h").__proto__.__proto__ == {}',
        'has(now.__proto__)',
        'release.fields.__proto__',
        '{"__proto__": 1}["__proto__"]'
    ])('%s is not allowed', (source) => {
        expect(run(source)).toBe('EXP-130')
    })

    it.each([
        'now[release.key]',
        'release.at[release.key]',
        'duration("1h")[release.key]',
        'release.fields[(release.key)]',
        'release.fields[release[release.key]]'
    ])('%s finds nothing under a computed __proto__', (source) => {
        expect(run(source)).toBe('EXP-200')
    })

    it('leaves other computed keys alone', () => {
        expect(run('release.fields[release.name] + release.fields[release.name + ""]')).toBe(2)
        expect(
            run('release.list[release.i] + release.list[ int("0") ] + release.list[(release.i) * 2.0]')
        ).toBe('xxx')
    })

    it.each([
        'has(now.getTime)',
        'has(now.constructor)',
        'has(release.at.getTime)',
        'has(release.at.year)',
        'has(release.name.length)',
        'has(release.list.length)'
    ])('%s is false, as of anything that is no map', (source) => {
        expect(run(source)).toBe(false)
    })

    it('still asks a map for its own keys', () => {
        expect(
            run('has(release.fields.a) && !has(release.fields.b) && !has(release.fields.constructor)')
        ).toBe(true)
        expect(run('[{"a": null}].all(item, has(item.a) && !has(item.b))')).toBe(true)
        expect(run('has(release.absent.a)')).toBe('EXP-200')
    })

    it.each(['constructor', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf'])(
        'refuses a call named %s as any other that there is none of',
        (name) => {
            for (const source of [`${name}("a")`, `"a".${name}()`]) {
                expect(compileCel(source, 'rule.when').issues[0]?.message, source).toContain('There is no')
            }
        }
    )
})

// An export or import of a published document only warns of these, so that the new draft can repair it.
describe('what is refused now and could be published once', () => {
    const issues = (source: string) => compileCel(source, 'rule.when').issues

    it.each([
        'release.a.or(release.b)',
        'release.a.orValue(release.b) == 1',
        'release.bind(release, release, true)',
        '[1].all(grant_x, true)',
        'release.__proto__ == null',
        'release["__proto__"] == null'
    ])('says so of %s', (source) => {
        expect(issues(source)).toMatchObject([{ code: 'EXP-130', wasAllowed: true }])
    })

    it.each([
        'cel.bind(x, true, x)',
        'type(release) == null',
        'release.grant_join() == ""',
        'grant_has(release, "a")',
        '[1].all(a, [1].all(b, [1].all(c, true)))'
    ])('does not say so of %s', (source) => {
        expect(issues(source)).toMatchObject([{ code: 'EXP-130' }])
        expect(issues(source)[0]).not.toHaveProperty('wasAllowed')
    })
})

// Ways a review found past what the library was held to: it goes by names, and by JavaScript's own rules.
describe('ways past the subset', () => {
    const facts = {
        release: {
            at: new Date(0),
            fields: { a: 1, __: 2, '1': 3 },
            list: ['x', 'y'],
            key: '__proto__',
            changedPaths: ['apps/a']
        }
    }
    const run = (source: string, activation: Record<string, unknown> = facts) => {
        const { program, issues } = compileCel(source, 'rule.when')

        if (!program) return issues[0]?.code

        const { value, error } = evaluateCel(program, activation)

        return error?.code ?? value
    }

    // A comprehension variable may be called `cel`, the one name the library's bind() is meant to stand on.
    it.each([
        '[1].all(cel, cel.bind(release, release.changes + release.changes, size(release) > 0))',
        '[1].all(cel, cel.orValue(1) == 1)',
        'release.a.bind(x, 1, true)'
    ])('refuses %s', (source) => {
        expect(compileCel(source, 'rule.when').issues).toMatchObject([{ code: 'EXP-130', wasAllowed: true }])
    })

    // A list as a key reads as the same text in JavaScript.
    it.each(['now[["__proto__"]] != null', 'duration("1h")[["__proto__"]] != null'])(
        'refuses %s when it is published',
        (source) => {
            expect(run(source)).toBe('EXP-120')
        }
    )

    it.each([
        ['release.at[["__proto__"]] != null', 'EXP-121'],
        ['release.at["__pro" + "to__"] != null', 'EXP-200'],
        ['release.fields[["a"]] == 1', 'EXP-121'],
        ['release.fields[null] == 1', 'EXP-121'],
        ['release.fields[release.fields] == 1', 'EXP-121'],
        ['[release.key].all(k, release.at[[k]] != null)', 'EXP-121'],
        ['release.at[release.at] != null', 'EXP-121']
    ])('%s reads nothing', (source, code) => {
        expect(run(source)).toBe(code)
    })

    it('leaves the type of a computed key to the check at publish', () => {
        expect(run('["a", "b"]["x" + "y"] == "a"')).toBe('EXP-120')
    })

    it('takes text, numbers and bools as computed keys', () => {
        expect(run('release.list[0 + 1] == "y" && release.fields["_" + "_"] == 2')).toBe(true)
        expect(run('{true: "t", false: "f"}[release.fields.a == 1] == "t"')).toBe(true)
        expect(run('release.fields[1u] == 3')).toBe(true)
    })

    // A call that takes a value of any type has the library work that type out, from the first it holds.
    it.each([{ odd: { constructor: 1 } }, { gone: undefined }])(
        'has() and pathsChanged() read a map whose first entry is %o',
        (first) => {
            const release = { ...first, fields: { ...first, approved: true }, changedPaths: ['apps/a'] }
            const source = 'has(release.fields.approved) && !has(release.fields.other)'

            expect(run(source, { release })).toBe(true)
            expect(run('pathsChanged("apps/*")', { release })).toBe(true)
        }
    )

    it('keeps what a caller refuses to have read from has()', () => {
        const refuse = (name: PropertyKey) => {
            if (name === 'secret') throw new ExpressionError('EXP-200', 'Release fact not available')
        }
        const release = new Proxy(
            {},
            {
                get(target, name, receiver) {
                    refuse(name)
                    return Reflect.get(target, name, receiver)
                },
                getOwnPropertyDescriptor(target, name) {
                    refuse(name)
                    return Reflect.getOwnPropertyDescriptor(target, name)
                }
            }
        )

        expect(run('has(release.secret)', { release })).toBe('EXP-200')
        expect(run('has(release.other)', { release })).toBe(false)
    })

    it('names what was written in its messages', () => {
        const without = compileCel('pathsChanged("a")', 'rule.when').program
        const twice = compileCel('has(release.a, release.b)', 'rule.when').issues[0]?.message

        expect(evaluateCel(without as never, {}).error?.message).toBe('Unknown variable: release')
        expect(twice).toContain('has(')
        expect(twice).not.toContain('grant_')
    })
})
