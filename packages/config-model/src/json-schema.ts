// SPDX-License-Identifier: Apache-2.0
// The config document as JSON Schema, for editors and other tools (03 §18). Made from the schema the parser
// reads with, so the two cannot describe different fields. It says what shape a document has, no more.

import { z } from 'zod'
import { projectConfigSchema, SCHEMA_VERSION } from './schema.ts'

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
