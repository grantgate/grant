// SPDX-License-Identifier: Apache-2.0

import { RELEASE_EVENT_TYPES, RELEASE_SOURCE_KINDS, RUN_STATUSES } from '@grantgate/config-model'
import { z } from 'zod'
import { paging, type RouteDoc } from './api-docs.ts'
import { ADMITTED_READ, RUNS_LOOKED_AT } from './release-ran.ts'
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

/** Where a listed release ran: for anyone who may list it, as reading its runs asks no more. */
export const ran = z.strictObject({
    runs: z
        .array(
            z.strictObject({
                id: z.string(),
                number: z.int(),
                status: z.enum(RUN_STATUSES),
                releaseRevision: z.int().nullable(),
                environment: z.strictObject({
                    id: z.string(),
                    name: z
                        .string()
                        .describe(
                            `As the published configuration names it. An environment that it no longer has is named as a run there was admitted, from at most ${ADMITTED_READ} older configurations for one list, and past those by its id.`
                        )
                })
            })
        )
        .describe(
            'The newest run in each environment, newest first: of the release’s current build where the environment has one, and else of an earlier build, which `releaseRevision` says.'
        ),
    onlyWithoutEnvironment: z.boolean().describe('It has runs, and none of them is in an environment.'),
    unfinished: z.boolean().describe('One of the runs looked at has not finished.'),
    olderRunsNotRead: z
        .boolean()
        .describe(`It has more than ${RUNS_LOOKED_AT} runs, and only the newest of them were looked at.`)
})

export const listedRelease = shown.extend({ ran })

export const releasePage = z.strictObject({
    items: z.array(listedRelease),
    nextCursor: z.string().nullable()
})

export const change = z.strictObject({
    sha: z.string(),
    message: z.string(),
    author: z.strictObject({ name: z.string(), login: z.string().nullable() }).nullable(),
    pr: z.int().nullable(),
    prUrl: z.string().nullable(),
    issues: z.array(z.string()),
    committedAt: z.iso.datetime().nullable()
})

export const releaseDetail = z.strictObject({
    release: shown,
    /** The first 500 the release was told of, in the order it was told them. */
    changes: z.array(change),
    project: z.strictObject({ id: z.string(), slug: z.string(), name: z.string() }),
    events: z.array(event),
    olderEvents: z.boolean(),
    deployments: z
        .record(
            z.string(),
            z.strictObject({
                status: z.enum(RUN_STATUSES).nullable(),
                runNumber: z.int().nullable(),
                finishedAt: z.iso.datetime().nullable()
            })
        )
        .describe(
            'Where this build of the release has been deployed, by the id of each environment of the published configuration: what conditions read as `release.deployments`. All null where it has not been.'
        )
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
