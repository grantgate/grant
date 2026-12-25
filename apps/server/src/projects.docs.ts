// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod'
import { paging, type RouteDoc } from './api-docs.ts'

export const project = z.strictObject({ id: z.string(), slug: z.string(), name: z.string() })
export const projectPage = z.strictObject({ items: z.array(project), nextCursor: z.string().nullable() })

export const createProject: RouteDoc = {
    id: 'createProject',
    summary: 'Create a project.',
    caller: 'member',
    answers: { 201: project },
    errors: { 403: ['auth.forbidden'], 409: ['project.slug_taken'] }
}

export const listProjects: RouteDoc = {
    id: 'listProjects',
    summary: "The organization's projects, by slug.",
    caller: 'member',
    answers: { 200: projectPage },
    query: paging
}
