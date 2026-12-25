// SPDX-License-Identifier: Apache-2.0

import { RELEASE_EVENT_TYPES, RELEASE_SOURCE_KINDS } from '@grantgate/config-model'
import { z } from 'zod'
import { paging, type RouteDoc } from './api-docs.ts'
import { release as announcedRelease } from './releases.docs.ts'

/** A release as it is read: with who or what announced it. */
export const shown = announcedRelease.extend({
    source: z.enum(RELEASE_SOURCE_KINDS),
    announcedBy: z.string(),
    supersededBy: z.string().nullable()
})

export const event = z.strictObject({
    id: z.int(),
    type: z.enum(RELEASE_EVENT_TYPES),
    actor: z.string(),
    payload: z.record(z.string(), z.unknown()),
    createdAt: z.iso.datetime()
})

export const releasePage = z.strictObject({ items: z.array(shown), nextCursor: z.string().nullable() })

export const releaseDetail = z.strictObject({
    release: shown,
    project: z.strictObject({ id: z.string(), slug: z.string(), name: z.string() }),
    events: z.array(event),
    olderEvents: z.boolean()
})

export const listReleases: RouteDoc = {
    id: 'listReleases',
    summary: "A project's releases, newest first.",
    caller: 'member',
    answers: { 200: releasePage },
    query: [
        { name: 'type', description: 'The id of a release type.' },
        { name: 'status', description: 'One or more release statuses, separated by commas.' },
        { name: 'q', description: 'Text to search for.' },
        ...paging
    ],
    errors: { 404: ['not_found'] }
}

export const release: RouteDoc = {
    id: 'getRelease',
    summary: 'One release and what happened to it.',
    caller: 'member',
    answers: { 200: releaseDetail },
    errors: { 404: ['not_found'] }
}
