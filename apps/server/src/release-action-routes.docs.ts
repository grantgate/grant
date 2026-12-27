// SPDX-License-Identifier: Apache-2.0

import { ACTION_STYLES, RUN_STATUSES } from '@grantgate/config-model'
import { z } from 'zod'
import { input } from './link-routes.docs.ts'

const said = { title: z.string(), detail: z.string() }
const reasons = z.array(z.strictObject({ ruleId: z.string(), reason: z.string() }))
const run = z.strictObject({ id: z.string(), number: z.int(), status: z.enum(RUN_STATUSES) })

/**
 * Why a button cannot be pressed, by the code that `POST /api/v1/runs` refuses with and its fields. `holder`
 * and `blockedBy` are without the `version` that POST also gives of a run.
 */
const blocked = z.discriminatedUnion('code', [
    z.strictObject({ ...said, code: z.literal('auth.forbidden'), permission: z.literal('action.run') }),
    z.strictObject({
        ...said,
        code: z.literal('run.not_in_run_list'),
        teamsOnly: z.literal(true).optional()
    }),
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
    blocked: blocked.nullable()
})

export const releaseActionsAnswer = z.strictObject({
    releaseId: z.string(),
    releaseRevision: z.int(),
    configRevisionId: z.string(),
    places: z.array(
        z.strictObject({
            environment: z
                .strictObject({ id: z.string(), name: z.string(), protected: z.boolean() })
                .nullable(),
            blocked: z.strictObject({ ...said, code: z.literal('run.policy_unavailable') }).nullable(),
            actions: z.array(offer)
        })
    ),
    /** Set where the conditions ran out of their budget, so that actions are not shown. */
    incomplete: z.string().nullable()
})
