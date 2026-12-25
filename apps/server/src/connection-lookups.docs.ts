// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'

export const lookupList = z.strictObject({
    items: z.array(
        z.strictObject({ value: z.string(), label: z.string(), description: z.string().optional() })
    ),
    // Some may be missing: more matched than are answered, or not all could be read.
    incomplete: z.boolean()
})

export type LookupList = z.infer<typeof lookupList>

export const lookup: RouteDoc = {
    id: 'lookupConnection',
    summary: 'What a connection offers to choose from, such as repositories and their branches.',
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
            description: 'The repository as owner/name, for its workflows, branches and tags.'
        },
        {
            name: 'q',
            description: 'Only what holds this text, in any case.',
            schema: { type: 'string', maxLength: 100 }
        }
    ],
    errors: {
        403: ['auth.forbidden'],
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
