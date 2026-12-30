// SPDX-License-Identifier: Apache-2.0

import { RELEASE_STATUSES, RUN_STATUSES } from '@grantgate/config-model'
import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'

export const liveEvent = z.union([
    z.strictObject({ kind: z.literal('hello') }).describe('The stream is open. Read what you show again.'),
    z.strictObject({
        kind: z.literal('run'),
        runId: z.string(),
        projectId: z.string(),
        releaseId: z.string(),
        status: z.enum(RUN_STATUSES)
    }),
    z.strictObject({
        kind: z.literal('release'),
        releaseId: z.string(),
        projectId: z.string(),
        status: z.enum(RELEASE_STATUSES)
    }),
    z
        .strictObject({ kind: z.enum(['config', 'draft']), projectId: z.string() })
        .describe('A configuration was published, or a draft changed (told to who may configure it).'),
    z.strictObject({ kind: z.literal('reset') }).describe('Changes were missed. Read what you show again.')
])

export const events: RouteDoc = {
    id: 'getEvents',
    summary:
        'What changes in the organization, as server-sent events: the data of each message is one of these, ids and a status only. A comment line every 15 seconds keeps the connection open. Nothing is kept or sent again, so read again after `hello`.',
    caller: 'member',
    answers: { 200: liveEvent },
    contentType: 'text/event-stream',
    answerHeaders: ['cache-control', 'x-accel-buffering'],
    errors: { 403: ['auth.forbidden'], 429: ['rate_limited'], 503: ['events.unavailable'] },
    refusalHeaders: [
        { status: 429, code: 'rate_limited', name: 'retry-after' },
        { status: 503, code: 'events.unavailable', name: 'retry-after' }
    ]
}
