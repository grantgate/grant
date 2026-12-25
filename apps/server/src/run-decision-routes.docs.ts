// SPDX-License-Identifier: Apache-2.0

import { merged, type RouteDoc } from './api-docs.ts'
import { acting, runAnswer } from './run-shared.docs.ts'

/** A decision or a cancellation can also be stored with its run not read after it. */
const settling = merged(acting, { 503: ['run.decision_recorded'] })

const deciding = merged(settling, {
    403: [
        'approval.not_eligible',
        'approval.self_approval',
        'auth.passkey_required',
        'auth.passkey_unavailable',
        'auth.step_up_required'
    ],
    409: [
        'approval.duplicate',
        'approval.expired',
        'run.invalid_config',
        'run.invalid_transition',
        'run.stale_revision',
        'run.unusable_id'
    ]
})

export const approve: RouteDoc = {
    id: 'approveRun',
    summary: 'Approve a run that awaits approval.',
    caller: 'member',
    answers: { 200: runAnswer },
    bodyOptional: true,
    errors: merged(deciding, {
        409: ['project.archived', 'run.policy_unavailable', 'run.rerun_not_allowed', 'run.unavailable'],
        423: ['run.freeze_active']
    })
}

export const reject: RouteDoc = {
    id: 'rejectRun',
    summary: 'Reject a run that awaits approval, saying why.',
    caller: 'member',
    answers: { 200: runAnswer },
    errors: deciding
}

export const cancel: RouteDoc = {
    id: 'cancelRun',
    summary: 'Cancel a run that was not sent, or that Grant cannot tell was started.',
    caller: 'member',
    answers: { 200: runAnswer },
    bodyOptional: true,
    errors: merged(settling, { 409: ['run.invalid_transition', 'run.unusable_id'] })
}
