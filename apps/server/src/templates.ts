// SPDX-License-Identifier: Apache-2.0
// The project templates Grant ships with: what there are, and the export each one is. A project is made
// from one by the import routes, which read it as they read any export. A template is built in by being in
// this list, never by what a file says of itself.

import { exportEnvelopeSchema } from '@grantgate/config-model'
import { templates } from '@grantgate/templates'
import { said } from '@grantgate/words'
import { Hono } from 'hono'
import type { z } from 'zod'
import { describe } from './api-docs.ts'
import type { OrgAuth } from './org-access.ts'
import { problem } from './problem.ts'
import { mayImport } from './project-import.ts'
import * as api from './templates.docs.ts'

/** By id: what a list says of each, and the export its file holds. */
const BUILT_IN = new Map(
    templates.map((file) => {
        // As it parses, so that what the schema defaults is there, as the answer's description says.
        const envelope = exportEnvelopeSchema.parse(file)
        const { metadata, docs } = envelope
        // A template without it does not parse.
        const { id, name, version, description, tags, icon, requires } = metadata as NonNullable<
            typeof metadata
        >
        const item = {
            id,
            name,
            version,
            description,
            tags,
            icon: icon ?? null,
            summary: docs?.summary ?? null,
            requires: requires ?? { connectors: [], executorKinds: [] }
        }

        return [id, { item, envelope }]
    })
)

/** For whoever may import, as a template is of use to nobody else. */
export function templateRoutes(auth: OrgAuth) {
    const app = new Hono()

    app.get('/', describe(api.listTemplates))
    app.get('/', async (c) => {
        const allowed = await mayImport(c, auth)
        if (!allowed.ok) return allowed.response
        const items = [...BUILT_IN.values()].map(({ item }) => item)

        return c.json({ items } satisfies z.infer<typeof api.templateList>)
    })

    app.get('/:template', describe(api.getTemplate))
    app.get('/:template', async (c) => {
        const allowed = await mayImport(c, auth)
        if (!allowed.ok) return allowed.response
        const found = BUILT_IN.get(c.req.param('template'))

        if (!found) {
            return problem(c, {
                status: 404,
                code: 'template.not_found',
                ...said('template.not_found', {
                    title: 'No such template',
                    detail: 'Grant ships no template of this id. List them with GET /api/v1/templates.'
                })
            })
        }

        return c.json(found.envelope as object)
    })

    return app
}
