// SPDX-License-Identifier: Apache-2.0

import { ACTION_STYLES, COLOR_TOKENS, RUN_STATUSES } from '@grantgate/config-model'
import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'
import { TRIED_CONFIGS } from './config-tools.ts'
import { input } from './link-routes.docs.ts'
import { words } from './words.docs.ts'

const said = { title: z.string(), detail: z.string(), words: words.optional() }
const reasons = z.array(
    z.strictObject({
        ruleId: z.string(),
        reason: z.string(),
        words: words.optional().describe('Where the reason is what Grant says of the rule, not its writer.')
    })
)
const run = z.strictObject({ id: z.string(), number: z.int(), status: z.enum(RUN_STATUSES) })

/** Why the person may not press a button, whatever the release is. */
const refusedPerson = [
    z.strictObject({ ...said, code: z.literal('auth.forbidden'), permission: z.literal('action.run') }),
    z.strictObject({
        ...said,
        code: z.literal('run.not_in_run_list'),
        teamsOnly: z.literal(true).optional()
    })
] as const

/**
 * Why a button cannot be pressed, by the code that `POST /api/v1/runs` refuses with and its fields. `holder`
 * and `blockedBy` are without the `version` that POST also gives of a run.
 */
const blocked = z.discriminatedUnion('code', [
    ...refusedPerson,
    z.strictObject({ ...said, code: z.literal('run.unavailable') }),
    z.strictObject({ ...said, code: z.literal('run.rule_blocked'), reasons }),
    z.strictObject({
        ...said,
        code: z.literal('run.freeze_active'),
        freezeReason: z.string().nullable(),
        freezeEndsAt: z.iso.datetime().nullable()
    }),
    z.strictObject({ ...said, code: z.literal('run.lock_conflict'), holder: run }),
    z.strictObject({ ...said, code: z.literal('run.rerun_not_allowed'), blockedBy: run })
])

const offer = z.strictObject({
    id: z.string(),
    label: z.string(),
    style: z.enum(ACTION_STYLES),
    dangerous: z.boolean(),
    /** A rule hides the action: it is offered only to who may configure the project. */
    hidden: z.literal(true).optional(),
    recommended: z.boolean(),
    recommendReason: z.string().nullable(),
    warnings: reasons,
    inputs: z.array(input),
    /** What to send in `X-Grant-Confirm`; null for none. `expected` is what the person types. */
    confirm: z
        .discriminatedUnion('kind', [
            z.strictObject({ kind: z.literal('dialog'), headerValue: z.literal('yes') }),
            z.strictObject({ kind: z.literal('typed'), expected: z.string(), headerValue: z.string() })
        ])
        .nullable(),
    /** A reason of at least 10 characters has to come with the run. */
    reasonRequired: z.boolean(),
    stepUp: z.boolean(),
    approvalsRequired: z.int(),
    blocked: blocked.nullable(),
    blockedForYou: z
        .discriminatedUnion('code', refusedPerson)
        .nullable()
        .optional()
        .describe(
            'Only of a read by the draft, where `blocked` says what the configuration, the calendar, the rules and other runs refuse everyone with: why you yourself could not press it, beside that.'
        )
})

const environment = z.strictObject({
    id: z.string(),
    name: z.string(),
    protected: z.boolean(),
    /** Where the configuration gives none, the one publishing chose. */
    color: z.enum(COLOR_TOKENS),
    /** What the places are sorted by: where the configuration gives none, its position in the document. */
    order: z.int()
})

const lastSucceeded = z
    .strictObject({
        run: z.strictObject({
            id: z.string(),
            number: z.int(),
            finishedAt: z.iso.datetime(),
            releaseRevision: z.int().nullable()
        }),
        release: z.strictObject({
            id: z.string(),
            tag: z.string().nullable(),
            version: z.string().nullable()
        })
    })
    .nullable()
    .describe(
        'Of the runs that succeeded in this environment of the project, the one that ended last, of any release and any action; null where there is none, and for the place with no environment. It is not what is deployed there: the configuration does not say which action deploys. `tag` and `version` are null where Grant does not have the release. `run.releaseRevision` is the build of the release the run was of, null for a run that kept none.'
    )

export const releaseActionsAnswer = z.strictObject({
    releaseId: z.string(),
    releaseRevision: z.int(),
    configRevisionId: z.string(),
    draftVersion: z
        .int()
        .nullable()
        .describe(
            'Of a read by the draft, the version of the draft that was judged, to tell an answer that a later save has overtaken; null where the published configuration was judged.'
        ),
    places: z.array(
        z.strictObject({
            environment: environment.nullable(),
            lastSucceeded,
            blocked: z.strictObject({ ...said, code: z.literal('run.policy_unavailable') }).nullable(),
            actions: z.array(offer)
        })
    ),
    /**
     * Set where actions are not shown: the conditions ran out of their budget, or, for who cannot configure
     * the project, the condition of an action could not be evaluated.
     */
    incomplete: z.string().nullable(),
    incompleteWords: z
        .array(words)
        .optional()
        .describe('The sentences `incomplete` joins with a space, in their order.')
})

export const releaseActions: RouteDoc = {
    id: 'getReleaseActions',
    summary:
        'What you can run with a release now, by environment. It only advises: POST /api/v1/runs judges each start, and alone judges the input values, whether enough approvers exist, how fresh a step-up is and whether your account id can be used (run.unusable_id). By the published configuration, what refuses the whole project is answered before anything about your role. Warnings are sent whatever `blocked` says. The configuration, the rules and the calendar are judged once for all who read a release, and kept for ten seconds after it is judged; roles and runs, `lastSucceeded` with them, are read anew. With `config=draft`, who may configure the project reads what would be offered if the open draft were published, with holds and `lastSucceeded` as they are now; whoever else asks is told only that they may not. There `blocked` is what the configuration and other runs refuse everyone with, and `blockedForYou` what refuses you. It does not say whether publishing the draft would be refused, apart from patterns over their limit, which are answered 422, and nothing can be started from it: POST /api/v1/runs judges by the published configuration. Judging a draft counts with your checks of a configuration, 15 a minute. What was judged is kept for each release until the draft is saved again or the release changes, for ten seconds at most and less where a calendar policy changes sooner, and reading it meanwhile counts nothing.',
    caller: 'member',
    query: [
        {
            name: 'config',
            description: 'Which configuration to judge by.',
            schema: { type: 'string', enum: [...TRIED_CONFIGS], default: 'published' }
        }
    ],
    answers: { 200: releaseActionsAnswer },
    errors: {
        403: ['auth.forbidden'],
        404: ['config.no_draft', 'not_found'],
        409: ['project.archived', 'project.not_published', 'run.invalid_config'],
        422: ['config.invalid', 'validation.failed'],
        429: ['rate_limited'],
        503: ['run.snapshot_unavailable']
    },
    refusalHeaders: [{ status: 429, code: 'rate_limited', name: 'Retry-After' }]
}
