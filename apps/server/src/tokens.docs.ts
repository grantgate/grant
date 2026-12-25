// SPDX-License-Identifier: Apache-2.0

import { PERMISSIONS } from '@grantgate/config-model'
import { z } from 'zod'
import { paging, type RouteDoc } from './api-docs.ts'

export const token = z.strictObject({
    id: z.string(),
    kind: z.enum(['ci', 'pat']),
    projectId: z.string().nullable(),
    name: z.string(),
    display: z.string(),
    scopes: z.array(z.enum(PERMISSIONS)),
    expiresAt: z.iso.datetime(),
    lastUsedAt: z.iso.datetime().nullable(),
    lastUsedIp: z.string().nullable(),
    revokedAt: z.iso.datetime().nullable(),
    createdBy: z.string().nullable(),
    createdAt: z.iso.datetime()
})

export const tokenPage = z.strictObject({ items: z.array(token), nextCursor: z.string().nullable() })

/** `token` is the secret itself, answered this once. */
export const created = z.strictObject({ token: z.string(), apiToken: token })

export const list: RouteDoc = {
    id: 'listTokens',
    summary: 'API tokens, without their secrets.',
    caller: 'member',
    answers: { 200: tokenPage },
    query: [{ name: 'project', description: 'The id or slug of a project.' }, ...paging],
    errors: { 403: ['auth.forbidden'], 404: ['not_found'] }
}

export const create: RouteDoc = {
    id: 'createToken',
    summary: 'Create a project CI token, shown once.',
    caller: 'member',
    answers: { 201: created },
    errors: { 403: ['auth.forbidden'], 404: ['not_found'] }
}

export const revoke: RouteDoc = {
    id: 'revokeToken',
    summary: 'Revoke a token.',
    caller: 'member',
    answers: { 204: null },
    errors: { 403: ['auth.forbidden'], 404: ['not_found'] }
}
