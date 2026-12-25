// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod'
import { merged, type RouteDoc } from './api-docs.ts'
import { acting, run } from './run-shared.docs.ts'

export const progress = z.strictObject({
    done: z.int(),
    total: z.int(),
    items: z.array(
        z.strictObject({
            id: z.string(),
            text: z.string(),
            required: z.boolean(),
            checked: z.boolean(),
            // Who ticked it and when, of a ticked item.
            by: z.string().optional(),
            at: z.string().optional()
        })
    )
})

/** `checklist` comes with a run of a checklist action only. */
export const work = z.strictObject({ run, checklist: progress.optional() })

export const checklist: RouteDoc = {
    id: 'tickRunChecklist',
    summary: 'Tick or untick an item of a running manual checklist.',
    caller: 'member',
    answers: { 200: work },
    errors: merged(acting, {
        409: [
            'project.archived',
            'run.invalid_config',
            'run.invalid_transition',
            'run.not_checklist',
            'run.unusable_id'
        ],
        503: ['run.work_recorded']
    })
}

export const finish: RouteDoc = {
    id: 'finishRun',
    summary: 'End a running run whose result a person or its workflow gives.',
    caller: 'member',
    answers: { 200: work },
    errors: merged(acting, {
        400: ['auth.ambiguous'],
        409: [
            'run.checklist_incomplete',
            'run.invalid_config',
            'run.invalid_transition',
            'run.not_manual',
            'run.unusable_id'
        ],
        503: ['run.work_recorded']
    })
}
