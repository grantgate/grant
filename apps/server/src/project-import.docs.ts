// SPDX-License-Identifier: Apache-2.0

import { anyObject, type RouteDoc } from './api-docs.ts'

export const checkImport: RouteDoc = {
    id: 'checkProjectImport',
    summary: 'Say what importing an export would make, and what it needs.',
    caller: 'member',
    answers: { 200: anyObject }
}

export const importProject: RouteDoc = {
    id: 'importProject',
    summary: 'Create a project with a draft from an export.',
    caller: 'member',
    answers: { 201: anyObject },
    answerHeaders: ['ETag']
}
