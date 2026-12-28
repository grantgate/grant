// SPDX-License-Identifier: Apache-2.0

import { PERMISSIONS, PROJECT_ROLES } from '@grantgate/config-model'
import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'

const roles = z.array(z.enum(PROJECT_ROLES))
const permissions = z.array(z.enum(PERMISSIONS))

export const mine = z.strictObject({ projectId: z.string(), roles, permissions })

export const holder = z.strictObject({
    userId: z.string(),
    roles,
    expiresAt: z.iso.datetime().nullable(),
    grantedBy: z.string().nullable(),
    grantedAt: z.iso.datetime()
})

export const holders = z.strictObject({ items: z.array(holder) })

/** What was just granted, with what it allows. */
export const granted = holder.extend({ permissions })

export const myAccess: RouteDoc = {
    id: 'getMyProjectAccess',
    summary: 'Your roles and permissions in a project.',
    caller: 'member',
    answers: { 200: mine },
    errors: { 404: ['not_found'] }
}

export const listAccess: RouteDoc = {
    id: 'listProjectAccess',
    summary: 'Who holds which roles in a project.',
    caller: 'member',
    answers: { 200: holders },
    errors: { 403: ['auth.forbidden'], 404: ['not_found'] }
}

export const grantAccess: RouteDoc = {
    id: 'grantProjectAccess',
    summary:
        'Set the roles a person holds in a project. Making someone project_admin, or for longer than they are one, needs a passkey confirmation from the last 5 minutes.',
    caller: 'member',
    answers: { 200: granted },
    errors: {
        403: ['auth.forbidden', 'auth.passkey_required', 'auth.passkey_unavailable', 'auth.step_up_required'],
        404: ['not_found'],
        409: ['access.changed'],
        422: ['access.not_a_member']
    }
}

export const revokeAccess: RouteDoc = {
    id: 'revokeProjectAccess',
    summary: 'Take away the roles a person holds in a project.',
    caller: 'member',
    answers: { 204: null },
    errors: { 403: ['auth.forbidden'], 404: ['not_found'] }
}
