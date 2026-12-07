// SPDX-License-Identifier: Apache-2.0
// ReDoS and injection corpora (.plan/07 §14). Patterns that take the JS RegExp engine seconds or
// minutes must finish quickly through RE2, whatever the input.
import { describe, expect, it } from 'vitest'
import { compileCel, evaluateCel } from './cel.ts'
import { render } from './template.ts'

const must = <T>(value: T | undefined): T => {
    if (value === undefined) {
        throw new Error('expected a compiled program')
    }
    return value
}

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

        for (const size of [1_000, 10_000]) {
            const tag = `${'a'.repeat(size)}!`
            const started = Date.now()
            const { error } = evaluateCel(must(program), { release: { tag } })
            expect(error).toBeUndefined()
            expect(Date.now() - started).toBeLessThan(500)
        }
    })

    it('routes matches() on any receiver through RE2, including inside comprehensions', () => {
        const { program } = compileCel('release.authors.exists(a, a.matches("(a+)+$"))', 'rule.when')
        const started = Date.now()
        expect(evaluateCel(must(program), { release: { authors: [`${'a'.repeat(5_000)}!`] } }).value).toBe(
            false
        )
        expect(Date.now() - started).toBeLessThan(500)
    })

    it('runs glob patterns through RE2 too', () => {
        const { program } = compileCel(`pathsChanged("${'**a'.repeat(20)}")`, 'rule.when')
        const started = Date.now()
        expect(
            evaluateCel(must(program), { release: { changedPaths: [`${'a'.repeat(5_000)}!`] } }).value
        ).toBe(false)
        expect(Date.now() - started).toBeLessThan(500)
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
