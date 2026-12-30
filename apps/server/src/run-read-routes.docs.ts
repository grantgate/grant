// SPDX-License-Identifier: Apache-2.0

import {
    EXECUTOR_KINDS,
    PROJECT_ROLES,
    RESULT_MODES,
    RUN_EVENT_TYPES,
    RUN_SOURCES,
    RUN_STATUSES,
    RUN_UNSTARTED
} from '@grantgate/config-model'
import { z } from 'zod'
import { paging, type RouteDoc } from './api-docs.ts'
import { MAX_LIMIT } from './paging.ts'
import { words } from './words.docs.ts'

const source = z.enum(RUN_SOURCES)
const decision = z.enum(['approved', 'rejected'])

/** Who did something: `name` is null when Grant has none it may show. */
const person = z.strictObject({ id: z.string(), name: z.string().nullable() })

/** What a stored value is shown as. */
const scalar = z.union([z.string(), z.number(), z.boolean()])

/** Where a run is at its provider, as far as it may be shown. */
const external = z.strictObject({ id: scalar.nullable(), url: scalar.nullable() }).nullable()

export const listedRun = z.strictObject({
    id: z.string(),
    number: z.int(),
    status: z.enum(RUN_STATUSES),
    project: z.strictObject({ id: z.string(), slug: z.string(), name: z.string() }),
    action: z.strictObject({ id: z.string(), label: z.string() }),
    environment: z.strictObject({ id: z.string(), name: z.string() }).nullable(),
    // `tag` and `version` are null when Grant does not have the release.
    release: z.strictObject({ id: z.string(), tag: z.string().nullable(), version: z.string().nullable() }),
    releaseRevision: z
        .int()
        .nullable()
        .describe(
            'The `revision` of the release the run was admitted for: an earlier one once the release was built again. Null for a run that kept none.'
        ),
    requester: person,
    source,
    createdAt: z.iso.datetime(),
    startedAt: z.iso.datetime().nullable(),
    unstarted: z
        .enum(RUN_UNSTARTED)
        .nullable()
        .describe(
            'Of a run with no `startedAt`, and null for one that has it. `never`: it did not start and will not, as nothing was sent or the provider plainly refused the request. `not_yet`: it waits to be approved or sent. `not_known`: the provider may have run it, or may be running it: look there before running the action again.'
        ),
    finishedAt: z.iso.datetime().nullable(),
    updatedAt: z.iso.datetime(),
    expiresAt: z.iso.datetime().nullable(),
    approvals: z.strictObject({ required: z.int(), recorded: z.int() }),
    dispatchUncertain: z.boolean(),
    external
})

export const runPage = z.strictObject({ items: z.array(listedRun), nextCursor: z.string().nullable() })

export const shownRun = listedRun.extend({
    environment: z
        .strictObject({ id: z.string(), name: z.string(), protected: z.boolean().nullable() })
        .nullable(),
    release: listedRun.shape.release.extend({ commitSha: z.string().nullable() }),
    reason: z.string().nullable(),
    // A secret input is left out. Null, and not empty, when nothing says which inputs were secret.
    inputs: z
        .array(
            z.strictObject({
                key: z.string(),
                label: z.string(),
                value: z.union([scalar, z.array(scalar.nullable()), z.null()])
            })
        )
        .nullable(),
    releaseChanged: z.boolean(),
    executor: z.enum(EXECUTOR_KINDS).nullable(),
    resultMode: z.enum(RESULT_MODES).nullable(),
    timeoutAt: z.iso.datetime().nullable(),
    // Those it has of conclusion, providerStatus, note, links and error.
    result: z.record(z.string(), z.unknown()).nullable()
})

export const runEvent = z.strictObject({
    id: z.int(),
    type: z.enum(RUN_EVENT_TYPES),
    fromStatus: z.enum(RUN_STATUSES).nullable(),
    toStatus: z.enum(RUN_STATUSES).nullable(),
    actor: z.string(),
    by: person.nullable(),
    // Which fields it has follows from `type`.
    payload: z.record(z.string(), z.unknown()),
    createdAt: z.iso.datetime()
})

export const approvers = z.strictObject({
    roles: z.array(z.string()),
    named: z.int(),
    unsupportedGroups: z.int()
})

/** Why something would be refused, with what else the refusal of that `code` knows. */
const blocked = z.strictObject({
    code: z.string(),
    title: z.string(),
    words: words.optional(),
    permission: z.string().optional(),
    reason: z.string().optional(),
    freezeReason: z.string().nullable().optional(),
    freezeEndsAt: z.iso.datetime().nullable().optional(),
    decision: decision.optional()
})

export const approval = z.strictObject({
    required: z.int(),
    // Of the approvals recorded, those whose approvers may still give them. Null once the run does not wait.
    counting: z.int().nullable(),
    expiresAt: z.iso.datetime().nullable(),
    decisions: z.array(
        z.strictObject({
            by: person,
            decision,
            kind: z.enum(['standard', 'break_glass']),
            counts: z.boolean().nullable(),
            comment: z.string().nullable(),
            at: z.iso.datetime(),
            source
        })
    ),
    approvers: approvers.nullable(),
    // What the reader may send while the run waits.
    mine: z
        .strictObject({
            canApprove: z.boolean(),
            canReject: z.boolean(),
            blocked: blocked
                .nullable()
                .describe('Why approving would be refused, or else why rejecting would; null when neither.'),
            rejectBlocked: blocked
                .nullable()
                .describe('Why rejecting would be refused, which `blocked` hides where approving is too.')
        })
        .nullable()
})

export const checklist = z.strictObject({
    instructions: z.string(),
    // None before the run starts, and none when it has no checklist.
    items: z.array(
        z.strictObject({
            id: z.string(),
            text: z.string(),
            required: z.boolean(),
            ticked: z.strictObject({ by: person, at: z.string() }).nullable()
        })
    ),
    completedBy: z.union([z.literal('requester'), z.literal('runners'), z.array(z.enum(PROJECT_ROLES))]),
    requireAllRequired: z.boolean(),
    // What the reader may send while the run goes on.
    mine: z
        .strictObject({
            canTick: z.boolean(),
            canFinish: z.boolean().describe('Whether you may finish the run as failed.'),
            canSucceed: z.boolean(),
            blocked: z
                .strictObject({
                    code: z.string(),
                    title: z.string(),
                    words: words.optional(),
                    reason: z
                        .enum(['ACTION_UNPUBLISHED'])
                        .optional()
                        .describe('With `auth.forbidden`: all that keeps you out is that the action is gone.')
                })
                .nullable()
                .describe(
                    'Why marking the run succeeded would be refused, which is also why whatever else is false here is; null when it would not. A run whose required items are not all ticked says so here though it can be ticked and failed. Where the checklist has no items, `canTick` is false with no reason.'
                )
        })
        .nullable()
})

export const oneRun = z.strictObject({
    run: shownRun.extend({ approval: approval.nullable(), checklist: checklist.nullable() }),
    events: z.array(runEvent),
    olderEvents: z.boolean()
})

/** The latest events say whether there are older ones, and those after one whether there are newer ones. */
export const eventPage = z.union([
    z.strictObject({ events: z.array(runEvent), olderEvents: z.boolean() }),
    z.strictObject({ events: z.array(runEvent), newerEvents: z.boolean() })
])

export const listRuns: RouteDoc = {
    id: 'listRuns',
    summary:
        "A project's runs, or those of every project that wait for approval, newest first. A filter given more than once is refused. `external` is where a run is at its provider, as its own page gives it.",
    caller: 'member',
    answers: { 200: runPage },
    query: [
        {
            name: 'projectId',
            description:
                "The id or slug of a project. Required, except with status=awaiting_approval, which lists every project's waiting runs."
        },
        { name: 'status', description: 'One or more run statuses, separated by commas.' },
        { name: 'actionId', description: 'The id of an action of the project. Needs projectId.' },
        { name: 'environmentId', description: 'The id of an environment of the project. Needs projectId.' },
        { name: 'releaseId', description: 'The id of a release of the project. Needs projectId.' },
        {
            name: 'source',
            description: `Where the runs were asked from: one or more of ${RUN_SOURCES.join(', ')}, separated by commas. Needs projectId.`
        },
        {
            name: 'requester',
            description:
                'Who asked: the `requester.id` of a run. An id that asked for none answers with no runs. Needs projectId.'
        },
        {
            name: 'since',
            description:
                'An ISO 8601 time with seconds and a zone, such as 2026-12-01T10:00:00Z: only runs created at it or later, to the millisecond. Seconds are needed, and an offset is written +07:00, its + as %2B in a URL. Needs projectId.'
        },
        {
            name: 'until',
            description:
                'As `since`: only runs created before it, and not at it. It must not be earlier than `since`. Needs projectId.'
        },
        ...paging
    ],
    errors: { 404: ['not_found'] }
}

export const runFilters = z.strictObject({
    requesters: z.strictObject({
        items: z.array(person),
        more: z
            .boolean()
            .describe(
                'Some who asked may be missing: there are more than are given, or the project has runs older than those read.'
            )
    })
})

export const getRunFilters: RouteDoc = {
    id: 'getRunFilters',
    summary:
        "What a project's list of runs can be filtered by: who asked for its newest 1,000 runs, at most 50 of them, the one who asked last first. `id` is what `requester=` takes. Actions and environments are in the published configuration.",
    caller: 'member',
    answers: { 200: runFilters },
    errors: { 404: ['not_found'] }
}

export const getRun: RouteDoc = {
    id: 'getRun',
    summary: 'One run, with its approval and its latest events.',
    caller: 'member',
    answers: { 200: oneRun },
    errors: { 404: ['not_found'] }
}

export const getProjectRun: RouteDoc = {
    id: 'getProjectRun',
    summary: 'One run by its number in its project, with its approval and its latest events.',
    caller: 'member',
    answers: { 200: oneRun },
    errors: { 404: ['not_found'] }
}

export const listRunEvents: RouteDoc = {
    id: 'listRunEvents',
    summary: "A run's events, oldest first: the latest ones, or those after one you have.",
    caller: 'member',
    answers: { 200: eventPage },
    query: [
        {
            name: 'after',
            description:
                'The id of an event, or 0, to page through the history: answers those after it, with newerEvents. Without it, the latest ones, with olderEvents.'
        },
        {
            name: 'limit',
            description: 'How many events to answer with; 50 when not given.',
            schema: { type: 'integer', minimum: 1, maximum: MAX_LIMIT }
        }
    ],
    errors: { 404: ['not_found'], 422: ['validation.failed'] }
}
