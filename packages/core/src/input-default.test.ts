// SPDX-License-Identifier: Apache-2.0
// An input's configured default is judged when the configuration is checked, by the rule that judges what a
// run is given, so that publishing cannot take what a run would refuse.

import { parseConfig, SCHEMA_VERSION } from '@grantgate/config-model'
import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { checkConfig, DEFAULT_GUARDRAILS, preparePublish } from './config-check.ts'
import { validateRunInputs } from './run-inputs.ts'

const context = { connections: new Map(), guardrails: DEFAULT_GUARDRAILS }
const options = {
    static: [
        { value: 'eu', label: 'Europe' },
        { value: 'us', label: 'America' }
    ]
}

/** A published project with one checklist action asking for `input`. */
const documentWith = (input: object) => ({
    schemaVersion: SCHEMA_VERSION,
    project: { slug: 'web', name: 'Web' },
    environments: [{ id: 'staging', name: 'Staging' }],
    releaseTypes: [
        {
            id: 'web',
            name: 'Web',
            detection: { sources: [{ kind: 'api' }] },
            matching: { tagPattern: { value: 'v*' } }
        }
    ],
    actions: [
        {
            id: 'ship',
            label: 'Ship',
            availability: { releaseTypes: ['web'], environments: ['staging'] },
            executor: { kind: 'manual.checklist' },
            inputs: [{ key: 'x', label: 'X', ...input }]
        }
    ]
})

/** What checking says of the input's default. */
const said = (input: object, transfer = false) => {
    const checked = checkConfig(documentWith(input), { ...context, transfer })
    const about = (issues: typeof checked.errors) =>
        issues.filter((issue) => issue.path === 'actions[ship].inputs[x].default')

    return { errors: about(checked.errors), warnings: about(checked.warnings) }
}

/** What a run that sends the default is told. */
function run(input: { default?: unknown }) {
    const fields = parseConfig(documentWith(input)).config?.actions[0]?.inputs ?? []
    const result = validateRunInputs(fields, { x: input.default }, { now: new Date('2026-12-10T10:00:00Z') })

    return result.ok ? [] : result.issues.map((issue) => issue.message)
}

describe('a literal default', () => {
    it.each<[string, { type: string; default: unknown; [more: string]: unknown }]>([
        ['text that does not match', { type: 'text', validation: { pattern: '^[a-z]+$' }, default: 'No 1' }],
        ['text too short', { type: 'textarea', validation: { minLength: 3 }, default: 'ab' }],
        ['a number for text', { type: 'text', default: 5 }],
        ['a written number', { type: 'number', default: '5' }],
        ['a number under the least', { type: 'number', validation: { min: 3 }, default: 1 }],
        ['a number off the step', { type: 'number', default: 1.5 }],
        ['yes for a yes-or-no', { type: 'boolean', default: 'yes' }],
        ['a written true', { type: 'boolean', default: 'true' }],
        ['a choice not offered', { type: 'select', options, default: 'asia' }],
        ['one choice where a list goes', { type: 'multiselect', options, default: 'eu' }],
        ['the same choice twice', { type: 'multiselect', options, default: ['eu', 'eu'] }],
        [
            'too many choices',
            { type: 'multiselect', options, validation: { maxItems: 1 }, default: ['eu', 'us'] }
        ],
        ['a moment without a zone', { type: 'datetime', default: '2026-12-31T09:30:00' }],
        ['a moment without seconds', { type: 'datetime', default: '2026-12-31T09:30Z' }],
        ['a day alone', { type: 'datetime', default: '2026-12-31' }],
        ['a day that does not exist', { type: 'datetime', default: '2026-02-30T10:00:00Z' }]
    ])('stops publishing when it is %s, as a run would refuse it', (_, input) => {
        const refused = run(input)
        const { errors } = said(input)

        expect(refused).toHaveLength(1)
        expect(errors).toEqual([
            expect.objectContaining({
                code: 'CFG-103',
                severity: 'error',
                pointer: ['actions', 0, 'inputs', 0, 'default'],
                message: `A run that keeps this default would be refused. ${refused[0]}`,
                // Then why a run would refuse it, by the id a run itself names it with.
                words: {
                    message: [
                        { id: 'CFG-103.default_refused' },
                        expect.objectContaining({ id: expect.stringMatching(/^input\./) })
                    ]
                }
            })
        ])
        expect(errors.flatMap(untold)).toEqual([])
        expect(
            preparePublish(documentWith(input), undefined, {
                ...context,
                requireApprovalForProtectedScope: false
            }).ok
        ).toBe(false)
    })

    it.each<[string, object]>([
        ['matching text', { type: 'text', validation: { pattern: '^[a-z]+$' }, default: 'abc' }],
        ['a number on the step', { type: 'number', validation: { min: 0.5, step: 0.5 }, default: 1.5 }],
        ['a yes-or-no', { type: 'boolean', default: false }],
        ['an offered choice', { type: 'select', options, default: 'eu' }],
        ['offered choices', { type: 'multiselect', options, default: ['us', 'eu'] }],
        ['a whole moment', { type: 'datetime', default: '2026-12-31T09:30:00+07:00' }],
        // Counted from the run, which publishing cannot know.
        [
            'a moment already past',
            { type: 'datetime', validation: { after: '0s' }, default: '2000-01-01T00:00:00Z' }
        ],
        ['an expression', { type: 'number', default: { expr: 'release.tag' } }],
        // Nothing is sent for an empty one.
        ['empty text', { type: 'text', required: true, validation: { minLength: 3 }, default: '' }],
        ['no choices', { type: 'multiselect', options, validation: { minItems: 1 }, default: [] }],
        ['of a field nothing can submit yet', { type: 'user', default: 'someone' }]
    ])('is taken when it is %s', (_, input) => {
        expect(said(input)).toEqual({ errors: [], warnings: [] })
    })

    it('only warns in an export or import, for the new draft to put right', () => {
        const { errors, warnings } = said({ type: 'boolean', default: 'yes' }, true)

        expect(errors).toEqual([])
        expect(warnings).toEqual([expect.objectContaining({ code: 'CFG-103', severity: 'warning' })])
    })
})

describe('a default on a secret input', () => {
    const secret = (value?: unknown) => ({ type: 'secret', ...(value !== undefined && { default: value }) })

    it.each<[string, unknown]>([
        ['text', 's3cr3t-value'],
        ['a number', 90210],
        ['a yes-or-no', false],
        ['a list', ['s3cr3t-value']],
        ['empty text', ''],
        // Text in an expression is stored as surely as text.
        ['an expression', { expr: "'s3cr3t-value'" }]
    ])('stops publishing when it is %s, without repeating it', (_, value) => {
        const { errors } = said(secret(value))

        expect(errors).toEqual([expect.objectContaining({ code: 'CFG-600', severity: 'error' })])
        expect(errors[0]?.message).toContain('named secret')
        expect(errors[0]?.words).toEqual({ id: 'CFG-600' })
        expect(JSON.stringify(errors)).not.toMatch(/s3cr3t|90210/)
    })

    it.each<[string, unknown]>([
        ['left out', undefined],
        ['null', null]
    ])('is taken when it is %s', (_, value) => {
        expect(said(secret(value))).toEqual({ errors: [], warnings: [] })
    })

    it('leaves a document that holds one readable, and only warns when it is moved', () => {
        expect(parseConfig(documentWith(secret('s3cr3t-value'))).config).toBeDefined()

        const { errors, warnings } = said(secret('s3cr3t-value'), true)

        expect(errors).toEqual([])
        expect(warnings).toEqual([expect.objectContaining({ code: 'CFG-600', severity: 'warning' })])
    })
})
