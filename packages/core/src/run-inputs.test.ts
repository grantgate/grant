// SPDX-License-Identifier: Apache-2.0

import type { Action } from '@grantgate/config-model'
import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { validateRunInputs } from './run-inputs.ts'

type Input = Action['inputs'][number]
const context = { now: new Date('2026-12-14T10:00:00Z') }
const options = {
    static: [
        { label: 'One', value: 'one' },
        { label: 'Two', value: 'two' }
    ]
}
const field = (type: Input['type'], extra: Partial<Input> = {}): Input => ({
    key: 'value',
    label: 'Value',
    type,
    required: true,
    help: '',
    default: null,
    visibleWhen: null,
    section: null,
    validation: {},
    filter: {},
    ...extra
})
const check = (input: Input, value: unknown) => validateRunInputs([input], { [input.key]: value }, context)

describe('run inputs', () => {
    it('checks text, required values, lengths and RE2 without reflecting submitted text', () => {
        const ticket = field('text', { validation: { minLength: 3, maxLength: 8, pattern: 'OPS-[0-9]+' } })
        expect(check(ticket, 'OPS-42')).toEqual({ ok: true, inputs: { value: 'OPS-42' } })
        for (const value of ['x', 'prefix OPS-1', 'OPS-12345', 'OPS-1\0', '\ud800', null]) {
            expect(check(ticket, value)).toMatchObject({ ok: false, issues: [{ pointer: '/inputs/value' }] })
        }
        expect(check(field('text'), '  ').ok).toBe(false)
        expect(check(field('text'), '🙂').ok).toBe(true)
        expect(check(field('text', { validation: { pattern: '[' } }), 'secret-like value')).toMatchObject({
            ok: false,
            issues: [{ message: 'The configured pattern is invalid. Ask a project builder to fix it.' }]
        })
    })

    it('requires numbers on the configured step and exact boolean types', () => {
        const quantity = field('number', { validation: { min: 0.1, max: 1, step: 0.2 } })
        expect(check(quantity, 0.3).ok).toBe(true)
        for (const value of ['0.3', 0, 0.2, 1.1, Infinity]) expect(check(quantity, value).ok).toBe(false)
        expect(check(field('number'), 0.5).ok).toBe(false)
        expect(check(field('number'), 1e-10).ok).toBe(false)
        expect(check(quantity, 0.30000000001).ok).toBe(false)
        const tiny = field('number', { validation: { min: 1e-10, step: 2e-10 } })
        expect(check(tiny, 3e-10).ok).toBe(true)
        expect(check(tiny, 4e-10).ok).toBe(false)
        expect(check(field('boolean'), false).ok).toBe(true)
        expect(check(field('boolean'), 'false').ok).toBe(false)
    })

    it.each([undefined, 1])('validates fractional step bases with step %s', (step) => {
        const quantity = field('number', { validation: { min: 0.5, max: 2.5, step } })
        for (const value of [0.5, 1.5, 2.5]) expect(check(quantity, value).ok).toBe(true)
        for (const value of [0, 1, 1.6, 3.5]) expect(check(quantity, value).ok).toBe(false)
        expect(check(field('number', { validation: { step } }), Number.MAX_SAFE_INTEGER + 1).ok).toBe(false)
    })

    it('passes fractional-base inputs to CEL as numbers and preserves their stored values', () => {
        const amount = field('number', { key: 'amount', validation: { min: 0.5, step: 1 } })
        const note = field('text', { key: 'note', visibleWhen: 'inputs.amount / 2.0 > 0.5' })
        expect(validateRunInputs([amount, note], { amount: 0.5 }, context)).toEqual({
            ok: true,
            inputs: { amount: 0.5, note: null }
        })
        expect(validateRunInputs([amount, note], { amount: 1.5 }, context)).toMatchObject({
            ok: false,
            issues: [{ pointer: '/inputs/note' }]
        })
    })

    it('allows only configured static choices and rejects duplicate selections', () => {
        const single = field('select', { options })
        const multiple = field('multiselect', { options, validation: { minItems: 1, maxItems: 2 } })
        expect(check(single, 'one').ok).toBe(true)
        expect(check(single, 'three').ok).toBe(false)
        expect(check(multiple, ['two', 'one']).ok).toBe(true)
        for (const value of [[], ['one', 'one'], ['one', 'three'], ['one', 'two', 'one']]) {
            expect(check(multiple, value).ok).toBe(false)
        }
    })

    it('uses the declared numeric type for visibility without changing the saved value', () => {
        const amount = field('number', { key: 'amount' })
        const note = field('text', { key: 'note', visibleWhen: 'inputs.amount % 2 == 0' })
        expect(validateRunInputs([amount, note], { amount: 3 }, context)).toEqual({
            ok: true,
            inputs: { amount: 3, note: null }
        })
        expect(validateRunInputs([amount, note], { amount: 4 }, context).ok).toBe(false)
    })

    it('validates zoned timestamps against the caller’s clock', () => {
        expect(check(field('datetime'), '2028-02-29T12:00:00Z').ok).toBe(true)
        expect(check(field('datetime'), '2027-02-29T12:00:00Z').ok).toBe(false)
        const date = field('datetime', { validation: { after: '1h', before: '3h' } })
        expect(check(date, '2026-12-14T18:00:00+07:00').ok).toBe(true)
        for (const value of [
            '2026-12-14',
            '2026-12-14T11:00:00',
            '2026-12-14T10:59:59Z',
            '2026-12-14T13:00:01Z'
        ]) {
            expect(check(date, value).ok).toBe(false)
        }
    })

    it('does not truncate fractions past the inclusive datetime upper bound', () => {
        const date = field('datetime', { validation: { after: '1h', before: '3h' } })
        for (const value of ['2026-12-14T20:00:00.00000+07:00', '2026-12-14T19:59:59.9999+07:00']) {
            expect(check(date, value)).toEqual({ ok: true, inputs: { value } })
        }
        expect(check(date, '2026-12-14T20:00:00.00001+07:00')).toMatchObject({
            ok: false,
            issues: [{ message: 'Choose a time at most 3h from now.' }]
        })
        expect(check(date, '2026-12-14T18:00:00.00001+07:00').ok).toBe(true)
    })

    it('rejects unknown and hidden inputs and shows required fields if visibility fails', () => {
        const flag = field('boolean', { key: 'enabled' })
        const note = field('text', { key: 'note', visibleWhen: 'inputs.enabled' })
        expect(validateRunInputs([flag, note], { enabled: false }, context)).toEqual({
            ok: true,
            inputs: { enabled: false, note: null }
        })
        expect(validateRunInputs([flag, note], { enabled: false, note: 'hidden' }, context)).toMatchObject({
            ok: false,
            issues: [{ pointer: '/inputs/note' }]
        })
        expect(validateRunInputs([flag, note], { enabled: true }, context).ok).toBe(false)
        expect(validateRunInputs([{ ...note, visibleWhen: 'inputs.missing' }], {}, context).ok).toBe(false)
        expect(validateRunInputs([], { 'other/~key': 'not permitted' }, context)).toMatchObject({
            ok: false,
            issues: [{ pointer: '/inputs/other~1~0key' }]
        })
    })

    describe('with a value too large for a condition to be read', () => {
        const long = 'x'.repeat(64 * 1024 + 1)
        const release = { fields: { payload: { 'someone@acme.test': long } } }
        const words =
            'Something in this release is too large for the conditions to be read: `release.fields.payload`. So whether this input is shown cannot be told. Send less in it when the release is announced.'
        const note = (extra: Partial<Input> = {}) =>
            field('text', { key: 'note', required: false, visibleWhen: 'false', ...extra })
        const judged = (fields: Input[], values: Record<string, unknown> = {}) =>
            validateRunInputs(fields, values, { ...context, release })

        it.each<[string, Input, Record<string, unknown>]>([
            ['a value was sent', note(), { note: 'sent' }],
            ['one is required', note({ required: true }), {}],
            ['its type cannot be run', note({ type: 'user' }), {}]
        ])('refuses the input where %s, and names the value', (_why, input, values) => {
            expect(judged([input], values)).toEqual({
                ok: false,
                untold: true,
                issues: [
                    {
                        pointer: '/inputs/note',
                        code: 'invalid_input',
                        message: words,
                        words: { id: 'input.too_large_release', params: { field: 'release.fields.payload' } }
                    }
                ]
            })
        })

        it('goes on as if an optional input with no value were hidden', () => {
            expect(judged([note()])).toEqual({ ok: true, inputs: { note: null } })
        })

        it('does not say that nothing can be told where another input is at fault too', () => {
            const refused = judged([note({ required: true }), field('text', { key: 'why' })])

            expect(refused).toMatchObject({
                ok: false,
                issues: [{ pointer: '/inputs/note' }, { pointer: '/inputs/why' }]
            })
            expect(refused).not.toHaveProperty('untold')
        })

        it('names a value that is not of the release, and advises nothing that cannot work', () => {
            const why = field('text', { key: 'why', visibleWhen: 'actor.name == "x"' })

            expect(validateRunInputs([why], {}, { ...context, actor: { name: long } })).toMatchObject({
                untold: true,
                issues: [
                    {
                        message:
                            'A value the conditions are given is too large for them to be read: `actor.name`. So whether this input is shown cannot be told.'
                    }
                ]
            })
        })
    })

    it('omits a hidden secret input even when the request explicitly sends null', () => {
        const credential = field('secret', { key: 'credential', visibleWhen: 'false' })
        const note = field('text', { key: 'note', required: false })
        expect(validateRunInputs([credential, note], { credential: null }, context)).toEqual({
            ok: true,
            inputs: { note: null }
        })
    })

    it('does not silently accept secrets, references, or unavailable remote options', () => {
        for (const type of ['secret', 'user', 'environment', 'release'] as const) {
            expect(check(field(type, { required: false }), null).ok).toBe(false)
            expect(check(field(type), 'never-reflect-this').ok).toBe(false)
        }
        expect(
            check(
                field('select', {
                    options: {
                        remote: {
                            url: 'https://acme.test',
                            itemsPath: '',
                            valueField: 'id',
                            labelField: 'name',
                            dependsOn: [],
                            cacheFor: '5m'
                        }
                    }
                }),
                null
            ).ok
        ).toBe(false)
    })
})

describe('the words beside what is wrong with a value', () => {
    it.each<[Partial<Input> & { type: Input['type'] }, unknown, string]>([
        [{ type: 'text' }, 7, 'input.text'],
        [{ type: 'text', validation: { minLength: 3 } }, 'a', 'input.length'],
        [{ type: 'text', validation: { pattern: 'v.*' } }, 'x', 'input.pattern'],
        [{ type: 'number' }, 'x', 'input.number'],
        [{ type: 'number', validation: { min: 2 } }, 1, 'input.min'],
        [{ type: 'number', validation: { max: 2 } }, 3, 'input.max'],
        [{ type: 'number', validation: { step: 5 } }, 3, 'input.step'],
        [{ type: 'boolean' }, 'yes', 'input.boolean'],
        [{ type: 'select', options: { static: [{ value: 'a', label: 'A' }] } }, 'b', 'input.option'],
        [
            { type: 'multiselect', options: { static: [{ value: 'a', label: 'A' }] } },
            'a',
            'input.option_count'
        ],
        [{ type: 'datetime' }, 'soon', 'input.timestamp'],
        [{ type: 'datetime', validation: { after: '1h' } }, '2000-01-01T00:00:00Z', 'input.after'],
        [{ type: 'text', required: true }, ' ', 'input.required']
    ])('names what is said of %o given %o, with nothing the English does not hold', (input, value, id) => {
        const { type, ...rest } = input
        const judged = validateRunInputs([field(type, { key: 'it', ...rest })], { it: value }, context)

        const issue = judged.ok ? undefined : judged.issues[0]
        expect(issue?.words?.id).toBe(id)
        expect(untold({ ...issue })).toEqual([])
    })
})
