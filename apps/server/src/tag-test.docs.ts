// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'
import { joinedWords } from './words.docs.ts'

const refusal = z.strictObject({
    code: z.string(),
    message: z.string(),
    words: joinedWords.optional(),
    hint: z.string().optional()
})

const version = z.strictObject({
    scheme: z.enum(['semver', 'calver', 'regex', 'none']),
    raw: z.string(),
    major: z.number().optional(),
    minor: z.number().optional(),
    patch: z.number().optional(),
    prerelease: z.array(z.string()),
    build: z.array(z.string())
})

/** What one release type makes of a tag: the version it reads, or why it does not take it. */
export const typeResult = z.strictObject({
    type: z.string(),
    version: version.nullable(),
    captures: z
        .record(z.string(), z.string())
        .optional()
        .describe('The named groups of a regex version pattern, when the type takes the tag.'),
    refusal: refusal.nullable()
})

export const tagResult = z.strictObject({
    tag: z.string(),
    type: z.string().nullable().describe('The type a release announced with this tag would have.'),
    version: version.nullable(),
    refusal: refusal.nullable().describe('What the announcement would be refused with.'),
    types: z.array(typeResult)
})

export const tested = z.strictObject({
    config: z.enum(['draft', 'published']),
    revisionId: z.string(),
    warning: z
        .string()
        .optional()
        .describe(
            'Set when the source asked about is not one that is sent today: nothing sends a release from it, or a part of it that no sender says was left out.'
        ),
    warningWords: joinedWords.optional().describe('What names each sentence of `warning`, in `message`.'),
    results: z.array(tagResult)
})

export const testTags: RouteDoc = {
    id: 'testReleaseTags',
    summary:
        'What announcing each tag would do, by the draft or the published configuration. A server process runs one test at a time, and takes 30 a minute from a person.',
    caller: 'member',
    answers: { 200: tested },
    answerHeaders: ['cache-control'],
    errors: {
        403: ['auth.forbidden'],
        404: ['not_found', 'config.no_draft', 'project.not_published'],
        409: ['config.unreadable'],
        422: ['config.invalid', 'release.test_too_slow'],
        429: ['rate_limited']
    },
    refusalHeaders: [{ status: 429, code: 'rate_limited', name: 'Retry-After' }]
}
