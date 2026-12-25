// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod'
import type { Errors, RouteDoc } from './api-docs.ts'
import { run } from './run-shared.docs.ts'

/** A workflow is not told the version, which is for people acting on the run. */
export const reported = z.strictObject({ run: run.omit({ version: true }) })

const callback: Errors = { 409: ['run.invalid_transition'], 503: ['run.busy'] }

export const finish: RouteDoc = {
    id: 'finishRunByCallback',
    summary: "Report a run's result from its workflow.",
    caller: 'runToken',
    answers: { 200: reported },
    errors: callback
}

export const events: RouteDoc = {
    id: 'reportRunEvent',
    summary: "Report a run's progress from its workflow.",
    caller: 'runToken',
    answers: { 200: reported },
    errors: callback
}
