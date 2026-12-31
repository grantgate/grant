// SPDX-License-Identifier: Apache-2.0

import { slug } from '@grantgate/config-model'
import { TRIED_EVENTS, type TriedEvent } from '@grantgate/core'
import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'
import { words } from './words.docs.ts'

const events = Object.keys(TRIED_EVENTS) as [TriedEvent, ...TriedEvent[]]
const statuses = [...new Set(Object.values(TRIED_EVENTS).flat())] as [string, ...string[]]

export const testRoutesBody = z.strictObject({
    document: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('The draft as it is being written, saved or not. Left out: the open draft.'),
    event: z.enum(events),
    status: z
        .enum(statuses)
        .optional()
        .describe('How the run ended. `run.finished` needs it; every other event has one status.'),
    releaseType: slug,
    environment: slug
        .nullable()
        .optional()
        .describe('Of a run event: where the run is. Left out or null: its action has no environment.'),
    action: slug
        .optional()
        .describe(
            'Of a run event: whose run it is, for the channels its `notify` adds. Left out: every action that runs for the release type in the environment may add its own.'
        )
})

export const routesTested = z.strictObject({
    revisionId: z.string().nullable().describe('The open draft that was read; null where one was sent.'),
    routes: z
        .array(
            z.strictObject({
                id: z.string(),
                result: z
                    .enum(['matched', 'not_matched', 'depends', 'failed', 'not_reached', 'not_tried'])
                    .describe(
                        '`depends`: the answer hangs on something of the event that is not picked, such as who ran it or a field of the release. `failed`: the condition could not be judged, so the route sends nothing. `not_reached`: a route before it said to read no further. `not_tried`: the conditions took more work than one trial has, so it could not be told.'
                    ),
                message: z.string().optional().describe('Of `failed`: why.'),
                words: words.optional()
            })
        )
        .describe('Every route of the document, in the order they are read.'),
    channels: z
        .array(
            z.strictObject({
                id: z.string(),
                sure: z.boolean().describe('False: whether it gets the card hangs on what is not picked.'),
                routes: z.array(z.string()).describe('The routes that send to it.'),
                default: z.boolean().describe('As the default channel, which gets what no route takes.'),
                actions: z.array(z.string()).describe('The actions whose `notify` sends to it.')
            })
        )
        .describe(
            'Who would be sent the card. Whether a channel can post is not asked: that takes its connection.'
        )
})

export const testRoutes: RouteDoc = {
    id: 'testRoutes',
    summary:
        'Which routes of a draft an event would match and which channels would get its card, read by the code that routes events, as if the event happened now and knowing only what is picked. Nothing is posted and nothing is written. A server process runs one test at a time, and takes 30 a minute from a person.',
    caller: 'member',
    answers: { 200: routesTested },
    answerHeaders: ['cache-control'],
    errors: {
        403: ['auth.forbidden'],
        404: ['not_found', 'config.no_draft'],
        422: ['config.invalid', 'validation.failed'],
        429: ['rate_limited']
    },
    refusalHeaders: [{ status: 429, code: 'rate_limited', name: 'Retry-After' }]
}
