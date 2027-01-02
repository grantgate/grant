// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'
import { joinedWords, words } from './words.docs.ts'

export const channelTested = z.strictObject({
    outcome: z
        .enum(['sent', 'failed', 'unknown'])
        .describe(
            '`sent`: the chat took the card. `failed`: the card is not there. `unknown`: Grant cannot tell whether it arrived, so look in the chat before sending another.'
        ),
    message: z.string().describe('What happened.'),
    hint: z.string().optional().describe('What to do about it.'),
    words: z.union([words, joinedWords]).optional(),
    retryAfterSeconds: z
        .number()
        .int()
        .optional()
        .describe('Of `failed`, where the chat asked to slow down: for how long.')
})

export const testChannel: RouteDoc = {
    id: 'testChannel',
    summary:
        'Sends one test card to a channel as the open draft has it, or as published where there is no draft, and answers with what happened. The card says who asked and that nothing was run or released. While the project has a protected environment, the channel must post where the published configuration has it post. A server process sends one test of a channel at a time, and takes 5 a minute from a person.',
    caller: 'member',
    answers: { 200: channelTested },
    answerHeaders: ['cache-control'],
    errors: {
        403: ['auth.forbidden'],
        404: ['not_found'],
        409: [
            'project.archived',
            'channel.unpublished',
            'channel.unavailable',
            'channel.test_running',
            'config.unreadable'
        ],
        422: ['config.invalid'],
        429: ['rate_limited']
    },
    refusalHeaders: [{ status: 429, code: 'rate_limited', name: 'Retry-After' }]
}
