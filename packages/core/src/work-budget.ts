// SPDX-License-Identifier: Apache-2.0
// What all the conditions of one unit of work may take together: a pass of a start, a card, a dry run. Each
// evaluation has a budget of its own, which alone lets a config of many conditions hold the thread for as many
// times that. This is counted in the same units, so no clock is read, and nothing is asked of what is kept
// compiled: the same release and config get the same answers.

import type { WorkBudget } from '@grantgate/expression'

/** Of about 100 ns each at the worst: some 10 s at that, and 7 s for the slowest searches measured. */
const WORK_UNITS = 100_000_000

const TOGETHER =
    'the conditions of this configuration together take too much for this release; use fewer of them, or ones that go through less of it'

/** What a condition says that was refused for the unit of work and not for itself (EXP-203). */
export const WORK_SPENT = `Cost budget exceeded: ${TOGETHER}`

/** One to a unit of work, made where the work begins. */
export const newWorkBudget = (units = WORK_UNITS): WorkBudget => ({
    left: units,
    compiled: new Set(),
    share: 0,
    why: TOGETHER
})
