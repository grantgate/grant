// SPDX-License-Identifier: Apache-2.0

import { RELEASE_STATUSES } from '@grantgate/config-model'
import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'

const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()])

/** What a release's field may hold, which the type test holds to core's `FieldValue`. */
export type Field = z.infer<typeof scalar> | Field[] | { [key: string]: Field }

export const fieldValue: z.ZodType<Field> = z
    .lazy(() => z.union([scalar, z.array(fieldValue), z.record(z.string(), fieldValue)]))
    .meta({ id: 'FieldValue' })

export const release = z.strictObject({
    id: z.string(),
    projectId: z.string(),
    type: z.string(),
    tag: z.string(),
    version: z.string(),
    commitSha: z.string().nullable(),
    ref: z.string().nullable(),
    url: z.string().nullable(),
    status: z.enum(RELEASE_STATUSES),
    revision: z.int(),
    fields: z.record(z.string(), fieldValue),
    readyAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime()
})

export const announced = z.strictObject({
    outcome: z.enum(['created', 'unchanged', 'updated', 'status_changed', 'reannounced']),
    release,
    warnings: z.array(z.strictObject({ field: z.string(), message: z.string() }))
})

export const announce: RouteDoc = {
    id: 'announceRelease',
    summary: 'Announce a release from CI. Sending it again changes nothing.',
    caller: 'ciToken',
    answers: { 200: announced, 201: announced }
}
