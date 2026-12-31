// SPDX-License-Identifier: Apache-2.0

import { RELEASE_STATUSES } from '@grantgate/config-model'
import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'
import { words } from './words.docs.ts'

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
    /** The most commits first; empty when no announce said. */
    authors: z.array(z.strictObject({ name: z.string(), login: z.string().nullable(), commits: z.int() })),
    buildUrl: z.string().nullable(),
    /** How many changes the release was told of, which may be more than it keeps. */
    changesCount: z.int(),
    readyAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime()
})

export const announced = z.strictObject({
    outcome: z.enum(['created', 'unchanged', 'updated', 'status_changed', 'reannounced']),
    release,
    warnings: z.array(z.strictObject({ field: z.string(), message: z.string(), words: words.optional() }))
})

export const announce: RouteDoc = {
    id: 'announceRelease',
    summary: 'Announce a release from CI. Sending it again changes nothing.',
    caller: 'ciToken',
    answers: { 200: announced, 201: announced },
    errors: {
        409: [
            'config.unreadable',
            'project.archived',
            'project.not_published',
            'release.reannounce_rejected',
            'release.withdrawn'
        ],
        422: [
            'release.ambiguous_type',
            'release.branch_not_allowed',
            'release.invalid_attempt',
            'release.invalid_commit',
            'release.invalid_fields',
            'release.invalid_pattern',
            'release.invalid_ref',
            'release.invalid_tag',
            'release.invalid_url',
            'release.missing_fields',
            'release.no_matching_type',
            'release.source_not_accepted',
            'release.unknown_type',
            'release.version_unreadable'
        ],
        429: ['rate_limited'],
        503: ['release.contended']
    }
}

/** The same path for a signed-in person, so the two are described as one operation. */
export const createByHand: RouteDoc = {
    id: 'createRelease',
    summary:
        'Signed in, create a release by hand: it is created once, and sending it again only fills in what one still building lacks.',
    caller: 'member',
    answers: { 200: announced, 201: announced },
    errors: {
        400: ['auth.ambiguous'],
        403: ['auth.forbidden'],
        404: ['not_found'],
        409: [
            'config.unreadable',
            'project.archived',
            'project.not_published',
            'release.exists',
            'release.withdrawn'
        ],
        422: [
            'release.ambiguous_type',
            'release.branch_not_allowed',
            'release.invalid_commit',
            'release.invalid_fields',
            'release.invalid_pattern',
            'release.invalid_ref',
            'release.invalid_tag',
            'release.invalid_url',
            'release.missing_fields',
            'release.no_matching_type',
            'release.source_not_accepted',
            'release.unknown_type',
            'release.version_unreadable'
        ],
        429: ['rate_limited'],
        503: ['release.contended']
    }
}
