// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod'
import type { Errors, RefusalHeader, RouteDoc } from './api-docs.ts'
import { run } from './run-shared.docs.ts'

/** A workflow is not told the version, which is for people acting on the run. */
export const reported = z.strictObject({ run: run.omit({ version: true }) })

const callback: Errors = {
    409: ['run.invalid_transition'],
    429: ['auth.too_many_refusals', 'rate_limited'],
    503: ['run.busy']
}
const retryLater: RefusalHeader[] = ['auth.too_many_refusals', 'rate_limited'].map((code) => ({
    status: 429,
    code,
    name: 'Retry-After'
}))

export const finish: RouteDoc = {
    id: 'finishRunByCallback',
    summary: "Report a run's result from its workflow. A run may send 60 a minute to each server process.",
    caller: 'runToken',
    answers: { 200: reported },
    errors: callback,
    refusalHeaders: retryLater
}

export const events: RouteDoc = {
    id: 'reportRunEvent',
    summary: "Report a run's progress from its workflow. A run may send 60 a minute to each server process.",
    caller: 'runToken',
    answers: { 200: reported },
    errors: callback,
    refusalHeaders: retryLater
}
