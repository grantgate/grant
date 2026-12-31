// SPDX-License-Identifier: Apache-2.0

import { LIMITS, RELEASE_STATUSES, slug } from '@grantgate/config-model'
import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'
import { SAMPLE_REFUSALS, sample } from './dry-run.docs.ts'
import { issue } from './project-config.docs.ts'
import { words } from './words.docs.ts'

export const testRulesBody = z.strictObject({
    document: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('The draft as it is being written, saved or not. Left out: the open draft.'),
    releaseTypes: z
        .array(slug)
        .max(LIMITS.releaseTypes)
        .optional()
        .describe('Whose releases to try. Left out: the types the rules apply to.'),
    sample: sample.optional().describe('A release typed by hand, judged as an announcement of it would be.')
})

const judged = z.strictObject({
    result: z.enum(['matched', 'not_matched', 'not_judged']),
    environments: z
        .array(z.string().nullable())
        .describe('Where it was found so. Null stands for the actions that have no environment.'),
    reason: z
        .string()
        .nullable()
        .describe(
            'What a release page says of the rule there: why it matched, or that it could not be judged.'
        ),
    code: z.string().nullable().describe('The EXP or TPL code of what failed.'),
    failed: z
        .enum(['when', 'reason'])
        .nullable()
        .describe('`reason`: the rule matched, but its reason could not be written, so other words stand.'),
    limit: z
        .enum(['together', 'release'])
        .optional()
        .describe(
            'Of a condition that was not judged for want of room: `together`, the conditions together had taken what one release may, and this one may be fine; `release`, a value of the release is too large to be read. Neither: the condition by itself.'
        )
})

const place = z.strictObject({
    environment: z.string().nullable().describe('Null: the place of the actions that have no environment.'),
    offered: z
        .array(z.string())
        .describe(
            'The actions the release has a button for here, those the rules disable or hide among them. As on the release page, one whose own condition could not be judged is not among them, nor one that a rule on it found no room for. None where the project is archived.'
        ),
    recommendedBy: z.string().nullable().describe('The rule whose recommendation `recommended` gives here.'),
    passed: z
        .array(
            z.strictObject({
                ruleId: z.string(),
                reason: z
                    .enum(['outranked', 'held', 'not_offered', 'not_judged', 'too_much'])
                    .describe(
                        '`outranked`: an earlier rule recommends another action. `held`: a rule disables or hides the action. `not_offered`: the release has no button for it here. `not_judged`: the action’s own condition could not be judged. `too_much`: the conditions together took more than one release may.'
                    ),
                by: z
                    .string()
                    .nullable()
                    .describe(
                        'The rule that stands in the way: of `outranked`, `held` and `too_much`. Null where the action’s own condition found no room left, which others may have spent.'
                    )
            })
        )
        .describe(
            'Matched rules whose recommendation came to nothing here. None where the project is archived.'
        )
})

const testedRelease = z.strictObject({
    id: z.string().nullable().describe('Null: the sample.'),
    tag: z.string(),
    type: z.string(),
    status: z.enum(RELEASE_STATUSES),
    rules: z
        .array(
            z.strictObject({
                ruleId: z.string(),
                judged: z
                    .array(judged)
                    .describe('One, unless environments differ; none where the rule does not apply.')
            })
        )
        .nullable()
        .describe('Null: not judged, as the releases before this one took all that a request may.'),
    recommended: z
        .array(
            z.strictObject({
                environment: z.string().nullable(),
                actionId: z.string(),
                reason: z.string().nullable()
            })
        )
        .describe(
            'The action the release would recommend in each environment that would recommend one. None where the project is archived.'
        ),
    unreadable: z
        .array(z.string())
        .describe('Environments whose calendar cannot be read: nothing is judged or recommended there.'),
    places: z
        .array(place)
        .optional()
        .describe(
            'Each environment that was judged, and then none. Left out where the release was not judged.'
        )
})

export type TestedRelease = z.infer<typeof testedRelease>

const written = z.strictObject({
    ruleId: z.string(),
    problems: z.array(
        issue.extend({
            range: z
                .strictObject({ start: z.int(), end: z.int() })
                .optional()
                .describe('Where in the text of that field, where the compiler says.')
        })
    )
})

export const rulesTested = z.strictObject({
    revisionId: z.string().nullable().describe('The open draft that was judged; null where one was sent.'),
    releases: z.array(testedRelease).describe('The sample first, then the latest releases, newest first.'),
    rules: z
        .array(written)
        .describe(
            'Every rule of the document, in its order: what publishing would find in its condition and its reason, releases to try or not. What regexes come to (CFG-409) is judged here for the rules alone, so publishing, which counts those of the whole document, may refuse one that passes here.'
        ),
    warnings: z
        .array(z.string())
        .describe('What announcing the sample would warn of, and that the project is archived.'),
    warningWords: z
        .array(words.nullable())
        .describe('What names each of `warnings`, in their order; null where one has no id.')
})

export const testRules: RouteDoc = {
    id: 'testRules',
    summary:
        'What each rule of a draft says of the latest 10 releases, and of one typed by hand, in each environment, and what each release would then recommend, judged as release pages judge; and what publishing would find wrong in the condition and reason of each rule. A sample that is refused is answered with 422 and no rule problems: for the problems alone, send `releaseTypes: []` and no sample. Nothing is written. A server process runs one test at a time, and takes 30 a minute from a person.',
    caller: 'member',
    answers: { 200: rulesTested },
    answerHeaders: ['cache-control'],
    errors: {
        403: ['auth.forbidden'],
        404: ['not_found', 'config.no_draft'],
        422: ['config.invalid', 'validation.failed', ...SAMPLE_REFUSALS],
        429: ['rate_limited']
    },
    refusalHeaders: [{ status: 429, code: 'rate_limited', name: 'Retry-After' }]
}
