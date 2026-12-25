// SPDX-License-Identifier: Apache-2.0

import { anyObject, type RouteDoc } from './api-docs.ts'

export const checklist: RouteDoc = {
    id: 'tickRunChecklist',
    summary: 'Tick or untick an item of a running manual checklist.',
    caller: 'member',
    answers: { 200: anyObject }
}

export const finish: RouteDoc = {
    id: 'finishRun',
    summary: 'End a running run whose result a person or its workflow gives.',
    caller: 'member',
    answers: { 200: anyObject }
}
