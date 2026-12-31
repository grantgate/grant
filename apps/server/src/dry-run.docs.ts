// SPDX-License-Identifier: Apache-2.0

import { slug } from '@grantgate/config-model'
import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'
import { TRIED_CONFIGS } from './config-tools.ts'
import { cursorUuid } from './paging.ts'
import { UNSTORABLE } from './unstorable.ts'

const uuid = z.string().transform((value, ctx) => {
    const id = cursorUuid(value)
    if (id) return id
    ctx.addIssue({ code: 'custom', message: 'Send a UUID.' })
    return z.NEVER
})

const inputValue = z.union([z.string(), z.number(), z.boolean(), z.array(z.string()).max(100), z.null()])

/** What an announcement of a sample would be refused with. */
export const SAMPLE_REFUSALS = [
    'release.invalid_tag',
    'release.invalid_commit',
    'release.unknown_type',
    'release.no_matching_type',
    'release.ambiguous_type',
    'release.version_unreadable',
    'release.invalid_pattern',
    'release.invalid_fields',
    'release.missing_fields'
] as const

/** A release typed by hand. */
export const sample = z.strictObject({
    tag: z.string().min(1).max(1024),
    type: slug.optional(),
    commit: z.string().max(100).optional(),
    fields: z.record(z.string().max(200), z.unknown()).optional()
})

export const dryRunBody = z
    .strictObject({
        config: z
            .enum(TRIED_CONFIGS)
            .optional()
            .describe('Left out: the open draft, or what is published where there is none.'),
        release: z.strictObject({ id: uuid }).optional().describe('A release of this project.'),
        sample: sample
            .optional()
            .describe('A release made up for this request: judged as an announcement is, and kept nowhere.'),
        environment: slug.nullable().default(null),
        inputs: z.record(z.string().max(200), inputValue).default({}),
        reason: z
            .string()
            .trim()
            .max(1000)
            .refine((value) => !UNSTORABLE.test(value), 'Send valid text.')
            .optional()
    })
    .refine((body) => (body.release === undefined) !== (body.sample === undefined), {
        path: ['release'],
        message: 'Send release or sample, one of the two.'
    })

export const CHECKS = [
    'project',
    'configuration',
    'availability',
    'rules',
    'calendar',
    'run_list',
    'confirmation',
    'reason',
    'step_up',
    'inputs',
    'approvals',
    'lock',
    'rerun',
    'supersede',
    'connection',
    'request'
] as const

const check = z.strictObject({
    check: z.enum(CHECKS),
    outcome: z
        .enum(['passes', 'blocks', 'asks', 'warns', 'recommends', 'not_judged'])
        .describe('asks: a start would ask this of you or of others first.'),
    message: z.string()
})

const httpRequest = z.strictObject({
    method: z.string(),
    url: z.string(),
    headers: z.record(z.string(), z.string()),
    body: z.string().optional().describe('The text as it would be sent.'),
    bodyCut: z.boolean().optional().describe('The body is longer than is answered: this is its start.')
})

const checklist = z.strictObject({
    instructions: z.string(),
    items: z.array(z.strictObject({ id: z.string(), text: z.string() }))
})

export const dryRun = z.strictObject({
    sent: z.literal(false),
    configuration: z.strictObject({ config: z.enum(TRIED_CONFIGS), revisionId: z.string() }),
    release: z.strictObject({
        id: z.string().nullable().describe('Null for a sample.'),
        tag: z.string(),
        type: z.string(),
        status: z.string()
    }),
    checks: z.array(check).describe('What starting this run now, as you, and sending it would find.'),
    request: z.union([httpRequest, checklist]).nullable().describe('•••• stands where a secret goes.'),
    requestError: z.string().optional().describe('Why there is no request.'),
    grantContext: z.record(z.string(), z.unknown()).optional(),
    secrets: z
        .array(z.strictObject({ name: z.string(), set: z.boolean() }))
        .describe('The names the request reads. `set`: the project or the connection keeps a value.'),
    result: z.strictObject({ mode: z.string(), timeoutMs: z.number() }),
    notes: z.array(z.string())
})

export const dryRunAction: RouteDoc = {
    id: 'dryRunAction',
    summary:
        'What an action would do for a release, without doing it: the checks a start and its send make, and the request it would send, secrets masked. Nothing is written or sent, and no name is looked up. In a minute a person may try what is published 30 times, and a draft as often as their 15 checks of a configuration leave; no more than 90 calls in all, refused ones too.',
    caller: 'member',
    answers: { 200: dryRun },
    answerHeaders: ['cache-control'],
    errors: {
        403: ['auth.forbidden'],
        404: ['not_found', 'config.no_draft', 'project.not_published'],
        409: ['config.unreadable'],
        422: ['config.invalid', 'validation.failed', ...SAMPLE_REFUSALS],
        429: ['rate_limited']
    },
    refusalHeaders: [{ status: 429, code: 'rate_limited', name: 'Retry-After' }]
}
