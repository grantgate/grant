// SPDX-License-Identifier: Apache-2.0
// Every saying that has an id: the fields it has and its parameters, one line each. An id is the code of the
// answer, with a word after it where the code says more than one thing, or a name of its own where there is no
// code. No id may stand inside another, as the other language keeps them as a tree.

import type { Saying } from './index.ts'

const titled = ['title', 'detail'] as const
const hinted = ['title', 'detail', 'hint'] as const
const reason = ['reason'] as const
const message = ['message'] as const

export const SAYINGS = {
    // Why a button cannot be pressed.
    'auth.forbidden.action_run': { fields: titled, params: {} },
    'run.not_in_run_list': { fields: titled, params: {} },
    'run.lock_conflict.wait': { fields: titled, params: { number: 'number' } },
    'run.rerun_not_allowed.after': { fields: titled, params: { number: 'number' } },
    'run.rule_blocked.ask': { fields: titled, params: {} },
    'run.rule_blocked.draft': { fields: titled, params: {} },
    'run.rule_blocked.too_large_release': { fields: titled, params: { field: 'string' } },
    'run.rule_blocked.too_large_given': { fields: titled, params: { field: 'string' } },
    'run.unavailable.state': { fields: titled, params: {} },
    'run.unavailable.broken': { fields: titled, params: { code: 'string' } },
    'run.unavailable.broken_draft': { fields: titled, params: { code: 'string' } },
    'run.unavailable.too_much': { fields: titled, params: {} },
    'run.unavailable.too_much_draft': { fields: titled, params: {} },
    'run.unavailable.too_large_release': { fields: titled, params: { field: 'string' } },
    'run.unavailable.too_large_given': { fields: titled, params: { field: 'string' } },
    'run.freeze_active.frozen': { fields: titled, params: {} },
    'run.freeze_active.outside_hours': { fields: titled, params: {} },
    // Why nothing can be run in a place.
    'run.policy_unavailable.ask': { fields: titled, params: {} },
    'run.policy_unavailable.draft_items': {
        fields: titled,
        params: { name: 'string', ids: 'list', hours: ['yes', 'no'] }
    },
    'run.policy_unavailable.draft_hours': { fields: titled, params: { name: 'string' } },
    'run.policy_unavailable.draft_calendar': { fields: titled, params: { name: 'string' } },
    // What Grant says of a rule, in place of the reason its writer gave.
    'rule.matched': { fields: reason, params: { name: 'string' } },
    'rule.unevaluable.plain': { fields: reason, params: { name: 'string' } },
    'rule.unevaluable.too_much': { fields: reason, params: { name: 'string' } },
    'rule.unevaluable.too_large_release': { fields: reason, params: { name: 'string', field: 'string' } },
    'rule.unevaluable.too_large_given': { fields: reason, params: { name: 'string', field: 'string' } },
    // Why a run was not started.
    'auth.session_changed.start': { fields: titled, params: {} },
    'run.stale_revision.start': { fields: titled, params: {} },
    'run.snapshot_unavailable.access': { fields: titled, params: {} },
    'rate_limited.run_requests': { fields: titled, params: {} },
    'run.replay_unavailable.existing': { fields: hinted, params: {} },
    'run.replay_unavailable.approval': { fields: titled, params: {} },
    'run.snapshot_unavailable.release': { fields: titled, params: {} },
    'run.snapshot_unavailable.configuration': { fields: titled, params: {} },
    'run.snapshot_unavailable.judging': { fields: titled, params: {} },
    'run.snapshot_unavailable.runs_read': { fields: titled, params: {} },
    'run.snapshot_unavailable.clock': { fields: titled, params: {} },
    'run.snapshot_unavailable.passkey': { fields: titled, params: {} },
    'run.snapshot_unavailable.recheck': { fields: titled, params: {} },
    'run.snapshot_unavailable.runs_changing': { fields: titled, params: {} },
    'run.snapshot_unavailable.busy': { fields: titled, params: {} },
    'not_found.release_to_run': { fields: titled, params: {} },
    'not_found.action_or_environment': { fields: titled, params: {} },
    'run.access_unavailable.check': { fields: titled, params: {} },
    'run.access_unavailable.save': { fields: titled, params: {} },
    'run.invalid_config.published': { fields: titled, params: {} },
    'run.invalid_config.integrity': { fields: titled, params: {} },
    'run.invalid_config.ownership': { fields: titled, params: {} },
    'run.invalid_config.not_published': { fields: titled, params: {} },
    'run.approvers_unavailable': { fields: titled, params: {} },
    'run.no_eligible_approver': { fields: titled, params: {} },
    'run.write_unconfirmed': { fields: titled, params: {} },
    'run.access_changed': { fields: titled, params: {} },
    'run.outside_window': { fields: titled, params: {} },
    'run.freeze_active.start_frozen': { fields: titled, params: {} },
    'run.freeze_active.start_outside_hours': { fields: titled, params: {} },
    'validation.failed.inputs': { fields: titled, params: {} },
    'validation.failed.inputs_untold': { fields: titled, params: {} },
    'run.unusable_id.start': { fields: titled, params: {} },
    'auth.clock_skew': { fields: titled, params: {} },
    'project.archived.run': { fields: titled, params: { slug: 'string' } },
    'validation.failed.reason': { fields: titled, params: { min: 'number' } },
    // What is wrong with a value a run was to take.
    'input.text': { fields: message, params: {} },
    'input.length': { fields: message, params: { min: 'number', max: 'number' } },
    'input.unsearched': { fields: message, params: {} },
    'input.pattern': { fields: message, params: {} },
    'input.pattern_broken': { fields: message, params: {} },
    'input.number': { fields: message, params: {} },
    'input.min': { fields: message, params: { min: 'number' } },
    'input.max': { fields: message, params: { max: 'number' } },
    'input.whole': { fields: message, params: {} },
    'input.step': { fields: message, params: { step: 'number', base: 'number' } },
    'input.boolean': { fields: message, params: {} },
    'input.no_options': { fields: message, params: {} },
    'input.option': { fields: message, params: {} },
    'input.option_count': { fields: message, params: { min: 'number', max: 'number' } },
    'input.options_once': { fields: message, params: {} },
    'input.timestamp': { fields: message, params: {} },
    'input.after': { fields: message, params: { after: 'string' } },
    'input.before': { fields: message, params: { before: 'string' } },
    'input.type_unsupported': { fields: message, params: {} },
    'input.undeclared': { fields: message, params: {} },
    'input.unjudged': { fields: message, params: {} },
    'input.too_large_release': { fields: message, params: { field: 'string' } },
    'input.too_large_given': { fields: message, params: { field: 'string' } },
    'input.hidden': { fields: message, params: {} },
    'input.unsupported': { fields: message, params: {} },
    'input.required': { fields: message, params: {} },
    // What is said where actions are not shown.
    'incomplete.actions': { fields: message, params: {} },
    'incomplete.actions_draft': { fields: message, params: {} },
    'incomplete.recommendation': { fields: message, params: {} },
    'incomplete.recommendation_draft': { fields: message, params: {} },
    'incomplete.unevaluated': { fields: message, params: {} },
    'incomplete.too_large_release': { fields: message, params: { field: 'string' } },
    'incomplete.too_large_given': { fields: message, params: { field: 'string' } }
} as const satisfies Record<string, Saying>
