// SPDX-License-Identifier: Apache-2.0
// Every saying that has an id: the fields it has and its parameters, one line each. An id is the code of the
// answer, with a word after it where the code says more than one thing, or a name of its own where there is no
// code. No id may stand inside another, as the other language keeps them as a tree.

import type { Saying } from './index.ts'

const titled = ['title', 'detail'] as const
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
    // What is said where actions are not shown.
    'incomplete.actions': { fields: message, params: {} },
    'incomplete.actions_draft': { fields: message, params: {} },
    'incomplete.recommendation': { fields: message, params: {} },
    'incomplete.recommendation_draft': { fields: message, params: {} },
    'incomplete.unevaluated': { fields: message, params: {} },
    'incomplete.too_large_release': { fields: message, params: { field: 'string' } },
    'incomplete.too_large_given': { fields: message, params: { field: 'string' } }
} as const satisfies Record<string, Saying>
