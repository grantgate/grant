// SPDX-License-Identifier: Apache-2.0

import { anyObject, type RouteDoc } from './api-docs.ts'

export const finish: RouteDoc = {
    id: 'finishRunByCallback',
    summary: "Report a run's result from its workflow.",
    caller: 'runToken',
    answers: { 200: anyObject }
}

export const events: RouteDoc = {
    id: 'reportRunEvent',
    summary: "Report a run's progress from its workflow.",
    caller: 'runToken',
    answers: { 200: anyObject }
}
