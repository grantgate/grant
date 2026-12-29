// SPDX-License-Identifier: Apache-2.0

import { PERMISSIONS, PROJECT_ROLES } from '@grantgate/config-model'
import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'
import { MAX_EMAIL } from './email-address.ts'

const roles = z.array(z.enum(PROJECT_ROLES))
const permissions = z.array(z.enum(PERMISSIONS))

export const mine = z.strictObject({ projectId: z.string(), roles, permissions })

export const holder = z.strictObject({
    userId: z.string(),
    /** The person's account name, or null when the account is gone. */
    name: z.string().nullable(),
    /** The person's account email, or null when the account is gone. */
    email: z.string().nullable(),
    roles,
    expiresAt: z.iso.datetime().nullable(),
    grantedBy: z.string().nullable(),
    /** The name of the account that granted them, or null when it is gone. */
    grantedByName: z.string().nullable(),
    grantedAt: z.iso.datetime()
})

export const holders = z.strictObject({ items: z.array(holder) })

/** What was just granted, with what it allows. */
export const granted = holder.extend({ permissions })

export const person = z.strictObject({
    userId: z.string(),
    name: z.string(),
    email: z.string()
})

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

export const findPerson: RouteDoc = {
    id: 'findProjectAccessPerson',
    summary: 'Find a member of the organization by their account email, to give them roles in a project.',
    caller: 'member',
    answers: { 200: person },
    answerHeaders: ['cache-control'],
    query: [
        {
            name: 'email',
            description: `The account email address, exactly, compared in lowercase and given once (at most ${MAX_EMAIL} characters).`,
            required: true
        }
    ],
    errors: {
        403: ['auth.forbidden'],
        404: ['not_found', 'access.not_a_member'],
        422: ['validation.failed']
    }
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
