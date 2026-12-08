// SPDX-License-Identifier: Apache-2.0
// Property tests (.plan/07 §14): random JSON contexts and random templates from the grammar.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { compileCel } from './cel.ts'
import { parseTemplate, render } from './template.ts'

/** Property tests run hundreds of cases; a busy CI runner needs more than the default 5 s. */
const PROPERTY_TIMEOUT = 30_000

const ident = fc.stringMatching(/^[a-z_][a-z0-9_-]{0,6}$/)
const path = fc
    .tuple(fc.constantFrom('release', 'project', 'inputs', 'actor'), fc.array(ident, { maxLength: 3 }))
    .map(([head, rest]) => [head, ...rest].join('.'))
const filter = fc.constantFrom(
    'lower',
    'upper',
    'trim',
    'json',
    'join',
    'truncate(5)',
    'slice(0, 2)',
    "default('x')",
    'date'
)
const interpolation = fc
    .tuple(path, fc.array(filter, { maxLength: 3 }))
    .map(([p, filters]) => `{{ ${[p, ...filters].join(' | ')} }}`)
const template = fc
    .array(fc.oneof(interpolation, fc.string({ maxLength: 10 })), { maxLength: 6 })
    .map((parts) => parts.join(''))
const context = fc.record({
    release: fc.dictionary(ident, fc.jsonValue({ maxDepth: 2 })),
    project: fc.dictionary(ident, fc.jsonValue({ maxDepth: 2 })),
    inputs: fc.dictionary(ident, fc.jsonValue({ maxDepth: 2 })),
    actor: fc.dictionary(ident, fc.jsonValue({ maxDepth: 2 }))
})
const targets = fc.constantFrom('inputs', 'body-json', 'header', 'text') as fc.Arbitrary<
    'inputs' | 'body-json' | 'header' | 'text'
>

describe('template properties', () => {
    it('never throws: every failure is a TPL issue', { timeout: PROPERTY_TIMEOUT }, () => {
        fc.assert(
            fc.property(template, context, targets, fc.boolean(), (source, activation, target, strict) => {
                const { value, error } = render(source, activation, { context: 'mapping', target, strict })
                if (error) {
                    expect(error.code).toMatch(/^TPL-\d{3}$/)
                } else {
                    expect(value).not.toBeUndefined()
                }
            }),
            { numRuns: 500 }
        )
    })

    it('parses any string without throwing', { timeout: PROPERTY_TIMEOUT }, () => {
        fc.assert(
            fc.property(fc.string({ maxLength: 200 }), (source) => {
                const { ast, issues } = parseTemplate(source)
                expect(ast !== undefined || issues.length > 0).toBe(true)
            }),
            { numRuns: 1000 }
        )
    })

    it('keeps the type of a whole-value interpolation', { timeout: PROPERTY_TIMEOUT }, () => {
        fc.assert(
            fc.property(fc.jsonValue({ maxDepth: 3 }), (value) => {
                const rendered = render(
                    '{{ inputs.value }}',
                    { inputs: { value } },
                    { context: 'mapping', target: 'body-json' }
                )
                expect(rendered.value).toEqual(value)
            }),
            { numRuns: 500 }
        )
    })

    it('renders values verbatim, never as templates', { timeout: PROPERTY_TIMEOUT }, () => {
        fc.assert(
            fc.property(fc.string({ maxLength: 100 }), (value) => {
                const rendered = render(
                    '{{ inputs.value }}',
                    { inputs: { value } },
                    { context: 'mapping', target: 'body-json' }
                )
                expect(rendered.value).toBe(value)
            }),
            { numRuns: 500 }
        )
    })

    it('never emits a line break into a header', { timeout: PROPERTY_TIMEOUT }, () => {
        fc.assert(
            fc.property(fc.string({ maxLength: 50 }), (value) => {
                const { value: header, error } = render(
                    'x-{{ inputs.value }}',
                    { inputs: { value } },
                    { context: 'executor.config', target: 'header' }
                )
                expect(error?.code ?? (/[\r\n\0]/.test(header as string) ? 'leak' : 'ok')).toMatch(
                    /^(TPL-130|ok)$/
                )
            }),
            { numRuns: 500 }
        )
    })
})

describe('CEL properties', () => {
    it('compiles any string without throwing', { timeout: PROPERTY_TIMEOUT }, () => {
        fc.assert(
            fc.property(fc.string({ maxLength: 120 }), (source) => {
                const { program, issues } = compileCel(source, 'rule.when')
                expect(program !== undefined || issues.every((item) => /^EXP-\d{3}$/.test(item.code))).toBe(
                    true
                )
            }),
            { numRuns: 1000 }
        )
    })
})
