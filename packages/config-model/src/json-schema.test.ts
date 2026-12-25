// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { EXAMPLES, minimal } from './examples.fixtures.ts'
import { projectConfigJsonSchema } from './json-schema.ts'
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
