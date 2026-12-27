// SPDX-License-Identifier: Apache-2.0

import { RUN_STATUSES } from '@grantgate/config-model'
import { z } from 'zod'
import { paging, type RouteDoc } from './api-docs.ts'
import { listedRun } from './run-read-routes.docs.ts'

export const runningNow = z.strictObject({
    items: z.array(listedRun),
    more: z.boolean().describe('There are more than are given: the list of runs has them all.')
})

export const overviewRunning: RouteDoc = {
    id: 'getOverviewRunning',
    summary:
        'The runs that are queued or running now in the organization’s projects that are not archived, newest first, at most 50.',
    caller: 'member',
    answers: { 200: runningNow },
    answerHeaders: ['cache-control']
}

const place = z.strictObject({
    id: z.string(),
    name: z.string(),
    color: z.string().nullable(),
    protected: z.boolean(),
    lastSucceeded: z
        .strictObject({
            run: z.strictObject({ id: z.string(), number: z.int(), finishedAt: z.iso.datetime() }),
            release: z.strictObject({
                id: z.string(),
                tag: z.string().nullable(),
                version: z.string().nullable()
            })
        })
        .nullable()
        .describe('The run that succeeded here last, and its release: what is there now.'),
    newest: z
        .strictObject({
            id: z.string(),
            number: z.int(),
            status: z.enum(RUN_STATUSES),
            createdAt: z.iso.datetime()
        })
        .nullable()
        .describe('The run asked for here last, whatever came of it.')
})

export const environmentMatrix = z.strictObject({
    items: z.array(
        z.strictObject({
            id: z.string(),
            slug: z.string(),
            name: z.string(),
            environments: z
                .array(place)
                .describe('As published, in order; none for a project that has published nothing.')
        })
    ),
    nextCursor: z.string().nullable()
})

export const overviewEnvironments: RouteDoc = {
    id: 'getOverviewEnvironments',
    summary:
        'Of each project that is not archived, by slug, a page at a time: its published environments, what is in each and how the newest run there stands.',
    caller: 'member',
    answers: { 200: environmentMatrix },
    answerHeaders: ['cache-control'],
    query: paging
}
