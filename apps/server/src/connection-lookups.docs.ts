// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'
import { words } from './words.docs.ts'

const input = z
    .strictObject({
        type: z.enum(['text', 'number', 'boolean', 'choice']),
        required: z.boolean(),
        default: z.string().optional(),
        mustSend: z
            .literal(true)
            .optional()
            .describe('A request without this input is refused: it is required and has no default.'),
        mustSendUnknown: z
            .literal(true)
            .optional()
            .describe('Whether a request without this input is refused cannot be told from the file.'),
        options: z.array(z.string()).optional()
    })
    .describe('Of `workflow_inputs`: what the workflow asks of the input that `value` names.')

export const lookupList = z.strictObject({
    items: z.array(
        z.strictObject({
            value: z.string(),
            label: z.string(),
            description: z.string().optional(),
            input: input.optional()
        })
    ),
    // Some may be missing: more matched than are answered, or not all could be read.
    incomplete: z.boolean(),
    itemsWhole: z
        .literal(true)
        .optional()
        .describe(
            'With `incomplete`: every item is named here; only what is said of some could not be told.'
        ),
    unusable: z
        .string()
        .optional()
        .describe(
            'Why what the list is of cannot be used, and what to do, such as a workflow without `workflow_dispatch`. `items` is then empty.'
        ),
    unusableWords: words.optional()
})

export type LookupList = z.infer<typeof lookupList>

export const lookup: RouteDoc = {
    id: 'lookupConnection',
    summary:
        'What a connection offers to choose from, such as repositories, their branches and the inputs a workflow declares.',
    caller: 'member',
    answers: { 200: lookupList },
    query: [
        {
            name: 'project',
            description:
                'The id or slug of the project being configured. Needed unless you are an owner or admin of the organization.'
        },
        {
            name: 'repo',
            description:
                'The repository as owner/name, for its workflows, branches, tags and the inputs of a workflow.'
        },
        {
            name: 'workflow',
            description: 'The file name of the workflow, such as deploy.yml, for `workflow_inputs`.'
        },
        {
            name: 'ref',
            description:
                'The branch or tag to read the workflow file on, for `workflow_inputs`; the default branch when left out.'
        },
        {
            name: 'q',
            description: 'Only what holds this text, in any case.',
            schema: { type: 'string', maxLength: 100 }
        }
    ],
    errors: {
        403: ['auth.forbidden', 'connection.not_allowed'],
        404: ['lookup.unsupported', 'not_found'],
        409: ['connection.disabled'],
        422: [
            'lookup.auth_failed',
            'lookup.forbidden',
            'lookup.invalid',
            'lookup.not_found',
            'validation.failed'
        ],
        429: ['lookup.limited', 'lookup.rate_limited'],
        502: ['lookup.unavailable']
    },
    refusalHeaders: [
        { status: 429, code: 'lookup.limited', name: 'retry-after' },
        { status: 429, code: 'lookup.rate_limited', name: 'retry-after' }
    ]
}
