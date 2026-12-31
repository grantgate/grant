// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'

/** What may be shown of a value: never the value. */
export const secret = z.strictObject({
    id: z.string().describe('Another one when a name is deleted and set again.'),
    connectionId: z.string(),
    name: z.string(),
    version: z.int(),
    fingerprint: z.string(),
    updatedAt: z.iso.datetime(),
    updatedBy: z.string().nullable(),
    /** The name of the account that set it, or null when it is gone. */
    updatedByName: z.string().nullable()
})

export const secrets = z.strictObject({ items: z.array(secret) })

export const list: RouteDoc = {
    id: 'listProjectSecrets',
    summary:
        'The secret values a project keeps, without the values: for each, its connection, version, fingerprint and who set it when.',
    caller: 'member',
    answers: { 200: secrets },
    answerHeaders: ['cache-control'],
    errors: { 403: ['auth.forbidden'], 404: ['not_found'] }
}
