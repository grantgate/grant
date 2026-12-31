// SPDX-License-Identifier: Apache-2.0
import { parseConfig, SCHEMA_VERSION } from '@grantgate/config-model'
import { untold } from '@grantgate/words/testing'
import { describe, expect, it } from 'vitest'
import { checkConfig, DEFAULT_GUARDRAILS } from './config-check.ts'
import { validateRunInputs } from './run-inputs.ts'

/** One action that a person ticks off, asking for one thing. */
const documentOf = (asked: object) => ({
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
            executor: { kind: 'manual.checklist', config: { items: [{ id: 'tell', text: 'Tell' }] } },
            result: { mode: 'manual' },
            inputs: [asked]
        }
    ]
})

const input = (type: string, more: object = {}) => ({ key: 'pick', label: 'Pick', type, ...more })
const choices = { options: { static: [{ value: 'a', label: 'A' }] } }
const remote = { url: '/regions', itemsPath: 'items', valueField: 'id', labelField: 'name' }

/** Whether a start that shows the input, and is sent no value for it, is taken. */
function starts(asked: object) {
    const inputs = parseConfig(documentOf(asked)).config?.actions[0]?.inputs ?? []

    return validateRunInputs(inputs, {}, { now: new Date('2026-01-01T00:00:00Z') }).ok
}

describe('a choice with nothing to choose from (CFG-102)', () => {
    const path = 'actions[ship].inputs[pick].options.static'
    const found = (more: object, type = 'select', transfer = false) => {
        const { errors, warnings } = checkConfig(documentOf(input(type, more)), {
            connections: new Map(),
            guardrails: DEFAULT_GUARDRAILS,
            transfer
        })
        // Whatever is said of the choices or the default is named.
        expect(
            [...errors, ...warnings].filter(({ code }) => code.startsWith('CFG-1')).flatMap(untold)
        ).toEqual([])
        const of = (issues: typeof errors) =>
            issues.filter(({ code }) => code.startsWith('CFG-1')).map((each) => `${each.code} ${each.path}`)

        return { errors: of(errors), warnings: of(warnings) }
    }

    it.each(['select', 'multiselect'])('refuses a required %s, which no run can answer', (type) => {
        expect(found({ required: true }, type)).toEqual({ errors: [`CFG-102 ${path}`], warnings: [] })
        expect(starts(input(type, { required: true }))).toBe(false)
    })

    it('says it once where the input has a default besides', () => {
        expect(found({ required: true, default: 'a' })).toEqual({
            errors: [`CFG-102 ${path}`],
            warnings: []
        })
    })

    it('only warns of a required one that a condition may hide', () => {
        const hidden = { required: true, visibleWhen: 'false' }

        expect(found(hidden)).toEqual({ errors: [], warnings: [`CFG-102 ${path}`] })
        expect(starts(input('select', hidden))).toBe(true)
    })

    it('still refuses a default of one that a condition may hide', () => {
        expect(found({ required: true, default: 'a', visibleWhen: 'false' })).toEqual({
            errors: ['CFG-103 actions[ship].inputs[pick].default'],
            warnings: []
        })
    })

    it.each(['select', 'multiselect'])('only warns of an optional %s, which can be left empty', (type) => {
        expect(found({}, type)).toEqual({ errors: [], warnings: [`CFG-102 ${path}`] })
        expect(starts(input(type))).toBe(true)
    })

    it('refuses the default of an optional one, which a run would send and be refused for', () => {
        expect(found({ default: 'a' })).toEqual({
            errors: ['CFG-103 actions[ship].inputs[pick].default'],
            warnings: []
        })
    })

    it('only warns of an import, for the new draft to repair', () => {
        expect(found({ required: true }, 'select', true)).toEqual({
            errors: [],
            warnings: [`CFG-102 ${path}`]
        })
    })

    it.each([
        ['options of its own', choices],
        ['options from a URL, which is said of as such', { options: { remote } }]
    ])('says nothing of one with %s', (_what, more) => {
        expect(found({ required: true, ...more })).toEqual({ errors: [], warnings: [] })
    })
})
