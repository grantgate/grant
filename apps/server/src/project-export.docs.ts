// SPDX-License-Identifier: Apache-2.0

import { anyObject, type RouteDoc } from './api-docs.ts'

export const exportProject: RouteDoc = {
    id: 'exportProject',
    summary: "Export a project's published configuration.",
    caller: 'member',
    answers: { 200: anyObject },
    answerHeaders: ['x-grant-revision']
}
