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

const since = z.iso.datetime()

export const needsYouList = z.strictObject({
    items: z
        .array(
            z.discriminatedUnion('kind', [
                z.strictObject({
                    kind: z
                        .enum(['approval', 'hand_work', 'failed', 'stalled'])
                        .describe(
                            '`approval`: the run waits for an approval you may give, and you did not ask for it. `hand_work`: a person finishes it, and you may; where its action is no longer published, you may at least end it as failed, which frees its lock. `failed`: yours, recorded as failed in the last 24 hours, whenever its provider says it happened. `stalled`: yours, unfinished and not one a person finishes, with nothing heard of it for 15 minutes: no event, and no answer from its provider.'
                        ),
                    since: since.describe(
                        'Since when it waits: when the run was asked for or started, recorded as failed, or last heard of.'
                    ),
                    run: listedRun
                }),
                z.strictObject({
                    kind: z
                        .literal('config_approval')
                        .describe('A configuration change that waits, and that you may approve.'),
                    since: since.describe('When it was submitted.'),
                    project: z.strictObject({ id: z.string(), slug: z.string(), name: z.string() }),
                    revisionId: z.string(),
                    submittedBy: z.strictObject({ id: z.string(), name: z.string().nullable() }).nullable()
                })
            ])
        )
        .describe('The longest waiting first.'),
    more: z
        .boolean()
        .describe(
            'The list is not whole: there are more than 50, or more than are looked at (the 500 runs that have waited longest and 100 of those judged; the 1,000 oldest unfinished ones and 200 of the running ones a role of yours could finish; 200 of your own), or some could not be read.'
        )
})

export const overviewNeedsYou: RouteDoc = {
    id: 'getOverviewNeedsYou',
    summary:
        'What waits for you in the organization: runs and configuration changes you may approve, runs you may finish by hand, and your own that failed or stalled. At most 50.',
    caller: 'member',
    answers: { 200: needsYouList },
    answerHeaders: ['cache-control']
}
