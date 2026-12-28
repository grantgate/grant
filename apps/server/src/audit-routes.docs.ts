// SPDX-License-Identifier: Apache-2.0

import { AUDIT_ACTIONS } from '@grantgate/config-model'
import { AUDIT_ACTOR_TYPES } from '@grantgate/db'
import { z } from 'zod'
import { anyObject, type RouteDoc } from './api-docs.ts'

export const auditItem = z.strictObject({
    id: z.string(),
    at: z.iso.datetime(),
    action: z.enum(AUDIT_ACTIONS),
    actor: z.strictObject({
        type: z.enum(AUDIT_ACTOR_TYPES),
        id: z.string(),
        /** The account's or token's or connection's name now; null when it cannot be named. */
        name: z.string().nullable()
    }),
    subject: z.strictObject({
        type: z.string(),
        id: z.string(),
        name: z.string().optional()
    }),
    project: z.strictObject({ id: z.string(), slug: z.string(), name: z.string() }).nullable(),
    /** Only for those who have `audit.read` in the organization. */
    ip: z.string().nullable().optional(),
    userAgent: z.string().nullable().optional(),
    payload: anyObject
})

export const auditPage = z.strictObject({
    items: z.array(auditItem),
    nextCursor: z.string().nullable()
})

export const listAudit: RouteDoc = {
    id: 'listAudit',
    summary: 'Read the organization’s audit log, newest first.',
    caller: 'member',
    answers: { 200: auditPage },
    query: [
        {
            name: 'project',
            description:
                'The id or slug of a project. Required for someone whose audit.read comes from a project role, who sees that project alone.'
        },
        { name: 'actor', description: 'An actor id, or a kind and id as `user:<id>`.' },
        { name: 'action', description: `One of ${AUDIT_ACTIONS.join(', ')}.` },
        { name: 'from', description: 'Include what happened at or after this time (inclusive).' },
        { name: 'to', description: 'Include what happened at or before this time (inclusive).' },
        {
            name: 'limit',
            description: 'How many items to answer with.',
            schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 }
        },
        { name: 'cursor', description: 'The nextCursor of the page before.' }
    ],
    errors: {
        403: ['auth.forbidden', 'auth.no_organization'],
        404: ['not_found'],
        422: ['validation.failed']
    }
}
