// SPDX-License-Identifier: Apache-2.0

import type { RouteDoc } from './api-docs.ts'
import { runAnswer } from './run-shared.docs.ts'

export const approve: RouteDoc = {
    id: 'approveRun',
    summary: 'Approve a run that awaits approval.',
    caller: 'member',
    answers: { 200: runAnswer },
    bodyOptional: true
}

export const reject: RouteDoc = {
    id: 'rejectRun',
    summary: 'Reject a run that awaits approval, saying why.',
    caller: 'member',
    answers: { 200: runAnswer }
}

export const cancel: RouteDoc = {
    id: 'cancelRun',
    summary: 'Cancel a run that was not sent, or that Grant cannot tell was started.',
    caller: 'member',
    answers: { 200: runAnswer },
    bodyOptional: true
}
