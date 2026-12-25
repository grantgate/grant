// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'
import { TRIED_CONFIGS } from './config-tools.ts'

export const snippet = z.strictObject({
    config: z.enum(TRIED_CONFIGS),
    revisionId: z.string(),
    language: z.enum(['yaml', 'bash', 'json', 'groovy']),
    title: z.string().describe('Where it goes, such as the path of a workflow file.'),
    content: z.string(),
    notes: z.array(z.string())
})

export const actionSnippet: RouteDoc = {
    id: 'getActionSnippet',
    summary: 'What to add to a repository so that an action can be run, written by its connector.',
    caller: 'member',
    answers: { 200: snippet },
    query: [
        {
            name: 'config',
            description: 'Read the action from the open draft or from what is published.',
            schema: { type: 'string', enum: [...TRIED_CONFIGS], default: 'draft' }
        }
    ],
    answerHeaders: ['cache-control'],
    errors: {
        403: ['auth.forbidden'],
        404: ['not_found', 'config.no_draft', 'project.not_published'],
        409: ['config.unreadable'],
        422: ['config.invalid', 'snippet.unavailable', 'validation.failed']
    }
}
