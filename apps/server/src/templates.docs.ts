// SPDX-License-Identifier: Apache-2.0

import { exportEnvelopeSchema } from '@grantgate/config-model'
import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'

const names = z.array(z.string())

export const templateList = z.strictObject({
    items: z.array(
        z.strictObject({
            id: z.string(),
            name: z.string(),
            version: z.string(),
            description: z.string(),
            tags: names,
            icon: z.string().nullable(),
            summary: z.string().nullable(),
            requires: z
                .strictObject({ connectors: names, executorKinds: names })
                .describe('What this server must run for a project made from it to work.')
        })
    )
})

const refused = { 403: ['auth.forbidden'] }

export const listTemplates: RouteDoc = {
    id: 'listTemplates',
    summary: 'List the project templates Grant ships with.',
    caller: 'member',
    answers: { 200: templateList },
    errors: refused
}

export const getTemplate: RouteDoc = {
    id: 'getTemplate',
    summary: 'Get one template as the export to check and import.',
    caller: 'member',
    answers: { 200: exportEnvelopeSchema },
    errors: { ...refused, 404: ['template.not_found'] }
}
