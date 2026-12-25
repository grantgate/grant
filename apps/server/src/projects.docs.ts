// SPDX-License-Identifier: Apache-2.0

import { anyObject, paging, type RouteDoc } from './api-docs.ts'

export const createProject: RouteDoc = {
    id: 'createProject',
    summary: 'Create a project.',
    caller: 'member',
    answers: { 201: anyObject }
}

export const listProjects: RouteDoc = {
    id: 'listProjects',
    summary: "The organization's projects, by slug.",
    caller: 'member',
    answers: { 200: anyObject },
    query: paging
}
