// SPDX-License-Identifier: Apache-2.0

import { CONNECTION_STATUSES } from '@grantgate/config-model'
import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'

/** Why the workflow of an action is not known to be set up. The first five say that it is not. */
export const WORKFLOW_PROBLEMS = [
    'not_configured',
    'not_found',
    'not_startable',
    'missing_inputs',
    'unsent_inputs',
    'not_checked',
    'templated',
    'no_connection',
    'not_allowed',
    'unreadable',
    'rate_limited',
    'not_answered'
] as const

const count = z.number().int()
const names = z.array(z.string())
const held = z
    .array(
        z.strictObject({
            id: z.string().describe('The source, action or channel.'),
            connection: z
                .string()
                .nullable()
                .describe('The name of its connection; null where there is no such connection.'),
            status: z.enum([...CONNECTION_STATUSES, 'missing', 'not_allowed'])
        })
    )
    .describe('Those whose connection does not work, or has not been tested.')
const refused = z
    .array(
        z.strictObject({
            id: z.string().nullable().describe('The item; null where the list itself is what is refused.'),
            codes: names.describe('As validating the configuration says them, such as `CFG-201`.')
        })
    )
    .nullable()
    .describe(
        'What publishing would refuse as it is written here. Null: its check was not run (`configuration.checked`).'
    )

export type Refused = NonNullable<z.infer<typeof refused>>

const item = <Key extends string, Facts extends z.ZodRawShape>(key: Key, facts: Facts) =>
    z.strictObject({
        key: z.literal(key),
        state: z.enum(['done', 'not_done', 'not_known']),
        skippable: z.boolean(),
        facts: z.strictObject(facts).optional().describe('Left out where the configuration cannot be read.')
    })

const items = z.discriminatedUnion('key', [
    item('source', { count, unhealthy: held, refused }),
    item('environments', { count, names, refused }),
    item('release_types', {
        count,
        names,
        withoutSource: names.describe(
            'Ids that no release can reach: with no `api` or `manual` source that names no `source` or `workflow`.'
        ),
        refused
    }),
    item('first_action', { count, unhealthy: held, refused }),
    item('workflow', {
        count: count.describe('The actions that start a GitHub workflow.'),
        problems: z.array(
            z.strictObject({
                action: z.string(),
                reason: z.enum(WORKFLOW_PROBLEMS),
                missing: names
                    .optional()
                    .describe('Of `missing_inputs`: what the workflow does not declare.'),
                unsent: names
                    .optional()
                    .describe('Of `unsent_inputs`: what the workflow requires and the action does not send.')
            })
        )
    }),
    item('channels', { count, unhealthy: held, refused }),
    item('access', {
        count: count.describe('The actions there are.'),
        nobodyRuns: names.describe('Actions that no member can run.'),
        tooFewApprovers: z.array(
            z.strictObject({
                action: z.string(),
                environment: z.string().nullable(),
                required: count,
                eligible: count
            })
        )
    }),
    item('publish', {
        revision: count.nullable(),
        errors: count
            .nullable()
            .describe(
                'How many errors publishing would answer. Null: there is nothing to count them in, the draft cannot be read, or the check was not run.'
            )
    }),
    item('first_release', { tag: z.string().nullable().describe('That of the newest release.') })
])

export type SetupItem = z.infer<typeof items>

export const setupChecklistAnswer = z.strictObject({
    configuration: z.strictObject({
        from: z
            .enum(['draft', 'published'])
            .nullable()
            .describe(
                'What was read: the draft where there is one that reads. Null: nothing is written, or none reads.'
            ),
        unreadable: z
            .array(z.enum(['draft', 'published']))
            .describe('What is written and cannot be read as a configuration.'),
        checked: z
            .boolean()
            .describe(
                'False: your checks for this minute are used up, so what publishing would refuse is not known and the steps that depend on it are `not_known`. Load again in a minute.'
            )
    }),
    items: z.array(items).describe('In the order they are done in.')
})

export const setupChecklist: RouteDoc = {
    id: 'getSetupChecklist',
    summary:
        'What a project still needs before its buttons work, computed from what is stored now. A step is not done where publishing would refuse what it is about; checking that after a change takes one of your checks, which validating and publishing share. No provider is asked unless `check` is `workflow`; then the workflow files of its GitHub actions are read, waiting a few seconds for them.',
    caller: 'member',
    query: [
        {
            name: 'check',
            description: '`workflow`: read the workflow files too.',
            schema: { type: 'string', enum: ['workflow'] }
        }
    ],
    answers: { 200: setupChecklistAnswer },
    answerHeaders: ['cache-control'],
    errors: {
        403: ['auth.forbidden'],
        404: ['not_found'],
        422: ['validation.failed'],
        429: ['rate_limited']
    },
    refusalHeaders: [{ status: 429, code: 'rate_limited', name: 'Retry-After' }]
}
