// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod'
import { paging, type RouteDoc } from './api-docs.ts'

export const project = z.strictObject({ id: z.string(), slug: z.string(), name: z.string() })
const standing = project.extend({
    archived: z.boolean().describe('An archived project starts nothing new.')
})
export const projectPage = z.strictObject({ items: z.array(standing), nextCursor: z.string().nullable() })
export const projectDetail = standing.extend({
    publishedRevisionId: z.string().nullable()
})

export const getProject: RouteDoc = {
    id: 'getProject',
    summary: 'A project of the organization, by id or slug.',
    caller: 'member',
    answers: { 200: projectDetail },
    errors: { 404: ['not_found'] }
}

export const changeProject: RouteDoc = {
    id: 'changeProject',
    summary:
        'Archive or restore a project, or rename one that has published nothing yet: the first publish takes the name from the configuration.',
    caller: 'member',
    answers: { 200: projectDetail },
    errors: { 403: ['auth.forbidden'], 404: ['not_found'], 409: ['project.name_from_config'] }
}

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
