// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { EXAMPLES, minimal } from './examples.fixtures.ts'
import { projectConfigJsonSchema, schemaWords } from './json-schema.ts'
import { parseConfig } from './parse.ts'

// Read back by a reader of JSON Schema, which refuses a keyword it cannot apply.
const reader = z.fromJSONSchema(projectConfigJsonSchema())

describe('the JSON Schema of the config document', () => {
    it('names itself and its dialect', () => {
        expect(projectConfigJsonSchema()).toMatchObject({
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            $id: 'https://docs.grantgate.dev/schema/project-config.v1.json'
        })
    })

    it.each(Object.entries(EXAMPLES))('accepts the %s example', (_, document) => {
        expect(reader.safeParse(document).error).toBeUndefined()
    })

    // What the description warns of, both ways.
    it('refuses text that is too long only for the space around it, which the parser trims', () => {
        const padded = { ...minimal, project: { ...minimal.project, name: ` ${'a'.repeat(60)} ` } }

        expect(parseConfig(padded).config?.project.name).toHaveLength(60)
        expect(reader.safeParse(padded).success).toBe(false)
        expect(projectConfigJsonSchema().description).toContain('trims the space')
    })

    it('refuses a $schema key in the document, as the parser does', () => {
        const pointed = { $schema: projectConfigJsonSchema().$id, ...minimal }

        expect(parseConfig(pointed).issues.map((issue) => issue.path)).toContain('$schema')
        expect(reader.safeParse(pointed).success).toBe(false)
    })

    it.each([
        ['a part that is missing', { ...minimal, environments: undefined }],
        ['a key that does not exist', { ...minimal, owner: 'someone' }],
        ['a value of another type', { ...minimal, project: { slug: 'docs-site', name: 7 } }],
        ['an id that is not a slug', { ...minimal, environments: [{ id: 'Production!', name: 'P' }] }],
        ['a choice that is not offered', { ...minimal, actions: [{ ...minimal.actions[0], style: 'loud' }] }],
        ['an empty list that needs an item', { ...minimal, releaseTypes: [] }],
        ['another schema version', { ...minimal, schemaVersion: 2 }]
    ])('refuses %s, as the parser does', (_, document) => {
        const written = JSON.parse(JSON.stringify(document)) as unknown

        expect(parseConfig(minimal).config).toBeDefined()
        expect(parseConfig(written).config).toBeUndefined()
        expect(reader.safeParse(written).success).toBe(false)
    })
})

describe('the words of the schema along a pointer', () => {
    const words = (pointer: string, file: 'document' | 'export' = 'document') =>
        schemaWords(
            pointer.split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part)),
            file
        )
            .map((word, at) => (word ? pointer.split('.')[at] : '?'))
            .join('.')

    it.each([
        // A field at its place, through lists and each branch of a union.
        ['releaseTypes.0.detection.sources.1.workflow', 'releaseTypes.?.detection.sources.?.workflow'],
        ['environments.0.health.application', 'environments.?.health.application'],
        ['actions.0.availability.visibleWhen', 'actions.?.availability.visibleWhen'],
        // The keys of a record over fixed names are the schema's own.
        [
            'environments.0.policies.businessHours.days.mon.0.1',
            'environments.?.policies.businessHours.days.mon.?.?'
        ],
        [
            'environments.0.policies.businessHours.days.someday',
            'environments.?.policies.businessHours.days.?'
        ],
        // A key a user chooses is not, whatever it says, nor anything under an unknown value.
        ['actions.0.mapping.workflow.label', 'actions.?.mapping.?.?'],
        ['actions.0.mapping.a.0.b', 'actions.?.mapping.?.?.?'],
        ['actions.0.executor.config.workflow.name', 'actions.?.executor.config.?.?'],
        // The config keys that checks here point at.
        ['actions.0.executor.config.repo', 'actions.?.executor.config.repo'],
        ['actions.0.executor.config.items.1', 'actions.?.executor.config.items.?'],
        ['actions.0.executor.config.items.1.repo', 'actions.?.executor.config.items.?.?'],
        ['actions.0.mapping.repo', 'actions.?.mapping.?'],
        // A word of another branch of a union counts: a health check that is `none` names no application.
        ['environments.0.health.kind', 'environments.?.health.kind'],
        // A word of the schema elsewhere is not one here.
        ['project.license', 'project.?'],
        ['document.project', '?.?'],
        ['constructor', '?'],
        ['project.__proto__', 'project.?']
    ])('reads %s', (pointer, shown) => {
        expect(words(pointer)).toBe(shown)
    })

    it.each([
        ['kind', 'kind'],
        ['metadata.requires.connectors.0', 'metadata.requires.connectors.?'],
        ['placeholders.workflow.options', 'placeholders.?.options'],
        ['document.actions.0.mapping.kind', 'document.actions.?.mapping.?'],
        ['document.actions.0.executor.config.repo', 'document.actions.?.executor.config.repo'],
        ['releaseTypes', '?']
    ])('reads %s of an export', (pointer, shown) => {
        expect(words(pointer, 'export')).toBe(shown)
    })
})
