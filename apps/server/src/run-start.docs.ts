// SPDX-License-Identifier: Apache-2.0

import type { RouteDoc } from './api-docs.ts'
import { runAnswer } from './run-shared.docs.ts'

export const startRun: RouteDoc = {
    id: 'startRun',
    summary: 'Ask to run an action on a release.',
    caller: 'member',
    answers: { 200: runAnswer, 201: runAnswer },
    headers: [
        {
            name: 'Idempotency-Key',
            description: 'A UUID made for this request. Sending both again answers with the same run.',
            required: true,
            schema: { type: 'string', format: 'uuid' }
        },
        {
            name: 'X-Grant-Confirm',
            description:
                "Required when the action or environment asks to confirm, or a project rule warns about the action: `yes`, or for a typed confirmation (a warning always asks for one) the environment's name (the release's tag when the action has none). A header holds ASCII only, so a name with other characters is sent as a JSON string, quotes included, with \\uXXXX escapes: the 428 that asks for it gives that as `headerValue`."
        }
    ],
    errors: {
        400: ['run.idempotency_key_required'],
        403: [
            'auth.forbidden',
            'auth.passkey_required',
            'auth.passkey_unavailable',
            'auth.step_up_required',
            'run.access_changed',
            'run.not_in_run_list'
        ],
        404: ['not_found'],
        409: [
            'project.archived',
            'run.invalid_config',
            'run.lock_conflict',
            'run.no_eligible_approver',
            'run.policy_unavailable',
            'run.rerun_not_allowed',
            'run.rule_blocked',
            'run.stale_revision',
            'run.unavailable',
            'run.unusable_id'
        ],
        422: ['idempotency.mismatch'],
        423: ['run.freeze_active'],
        428: ['run.confirm_required'],
        429: ['rate_limited'],
        503: [
            'auth.clock_skew',
            'run.access_unavailable',
            'run.approvers_unavailable',
            'run.outside_window',
            'run.replay_unavailable',
            'run.snapshot_unavailable',
            'run.write_unconfirmed'
        ]
    }
}
