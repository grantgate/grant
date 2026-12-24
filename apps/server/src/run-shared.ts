// SPDX-License-Identifier: Apache-2.0
// What starting a run and deciding on one must answer alike.

import type { Action, Environment } from '@grantgate/config-model'
import type { RunRow } from '@grantgate/db'

export function runView(run: Pick<RunRow, 'id' | 'number' | 'status' | 'version'>) {
    return { id: run.id, number: run.number, status: run.status, version: run.version }
}

/** Step-up (12 §14.1): a protected environment, or a step-up guard of the action or the environment. */
export const needsStepUp = (
    action: Pick<Action, 'guards'>,
    environment: Pick<Environment, 'protected' | 'policies'> | null
) => Boolean(environment?.protected || action.guards.stepUp || environment?.policies.stepUp)
