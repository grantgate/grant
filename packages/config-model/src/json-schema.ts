// SPDX-License-Identifier: Apache-2.0
// The config document as JSON Schema, for editors and other tools (03 §18). Made from the schema the parser
// reads with, so the two cannot describe different fields. It says what shape a document has, no more.

import { z } from 'zod'
import { exportEnvelopeSchema } from './export.ts'
import type { Segment } from './issues.ts'
import { EXECUTOR_CONFIG_KEYS, projectConfigSchema, SCHEMA_VERSION } from './schema.ts'

export const PROJECT_CONFIG_SCHEMA_ID = `https://docs.grantgate.dev/schema/project-config.v${SCHEMA_VERSION}.json`

export function projectConfigJsonSchema() {
    // As authored: what a default fills in may be left out.
    const { $schema, ...shape } = z.toJSONSchema(projectConfigSchema, { io: 'input' })

    return {
        $schema,
        $id: PROJECT_CONFIG_SCHEMA_ID,
        title: 'Grant project configuration',
        description:
            'The shape of a project configuration document. A document that passes may still be refused when it is published: references between ids, unique ids, expressions, templates, patterns, time zones, rules across fields and the size limit are not checked here. It is stricter in one way: Grant trims the space around names and other text before checking their length, so text that is too long only for that space fails here and is accepted by Grant.',
        ...shape
    }
}

/** The schema as a server serves it and as the docs site publishes it: the same text. */
export const projectConfigJsonSchemaText = () => JSON.stringify(projectConfigJsonSchema())

/** The parts of a JSON Schema that say what may stand under a key or an index. */
interface Shape {
    $ref?: string
    $defs?: Record<string, Shape>
    anyOf?: Shape[]
    oneOf?: Shape[]
    allOf?: Shape[]
    properties?: Record<string, Shape>
    propertyNames?: { enum?: unknown[] }
    additionalProperties?: Shape | boolean
    items?: Shape
    prefixItems?: Shape[]
}

const read = (schema: z.ZodType) => z.toJSONSchema(schema, { io: 'input' }) as Shape

let shapes: { document: Shape; export: Shape } | undefined

/**
 * Which segments of a pointer into a project file are the schema's own words at that place: a field there, or
 * a key of a record over fixed names. Any other was written by a user, and may be a value that is not to be
 * shown. An index is no word. `file` says what the pointer starts at: a document, or an export around one.
 * Where a value may take several shapes, a word of any of them counts: it is still the schema's.
 */
export function schemaWords(pointer: readonly Segment[], file: 'document' | 'export'): boolean[] {
    // An export holds its document as any object: what may stand there is the document's to say.
    if (file === 'export' && pointer[0] === 'document') {
        return [true, ...schemaWords(pointer.slice(1), 'document')]
    }
    shapes ??= { document: read(projectConfigSchema), export: read(exportEnvelopeSchema) }
    const root = shapes[file]
    /** Every shape a value may have, a reference followed and each branch of a union on its own. */
    const open = (shape: Shape): Shape[] => {
        if (shape.$ref) return open(root.$defs?.[shape.$ref.replace('#/$defs/', '')] ?? root)
        const branches = shape.anyOf ?? shape.oneOf ?? shape.allOf

        return branches ? branches.flatMap(open) : [shape]
    }
    let here = open(root)
    // An executor's config is its connector's to describe, so the walk knows nothing under it by itself.
    const configKeys: readonly unknown[] = Object.values(EXECUTOR_CONFIG_KEYS)
    const inConfig =
        file === 'document' &&
        pointer[0] === 'actions' &&
        pointer[2] === 'executor' &&
        pointer[3] === 'config'

    return pointer.map((segment, position) => {
        const under: Shape[] = []
        let word = false

        for (const shape of here) {
            if (typeof segment === 'number') {
                const item = shape.prefixItems?.[segment] ?? shape.items

                if (item) under.push(...open(item))
            } else if (shape.properties && Object.hasOwn(shape.properties, segment)) {
                word = true
                under.push(...open(shape.properties[segment] as Shape))
            } else if (typeof shape.additionalProperties === 'object') {
                word ||= shape.propertyNames?.enum?.includes(segment) ?? false
                under.push(...open(shape.additionalProperties))
            }
        }
        here = under

        return word || (inConfig && position === 4 && configKeys.includes(segment))
    })
}
