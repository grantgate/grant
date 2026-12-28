// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'

const invitation = z.strictObject({
    id: z.string(),
    email: z.string(),
    role: z.string(),
    invitedBy: z.string().nullable(),
    /** False once its sender may no longer give the role: the link no longer works. */
    usable: z.boolean(),
    expiresAt: z.iso.datetime(),
    createdAt: z.iso.datetime()
})
const organization = z.strictObject({ id: z.string(), name: z.string() })

export const pending = z.strictObject({ items: z.array(invitation) })

/** `link` holds the secret, answered this once. */
export const created = z.strictObject({ invitation, link: z.string() })

export const offer = z.strictObject({
    organization,
    email: z.string(),
    role: z.string(),
    invitedBy: z.string().nullable(),
    expiresAt: z.iso.datetime(),
    /** The signed-in person is a member already: there is nothing to accept. */
    member: z.boolean()
})

export const joined = z.strictObject({ organization, role: z.string() })

export const list: RouteDoc = {
    id: 'listInvitations',
    summary: 'Open invitations, newest first, without their links.',
    caller: 'member',
    answers: { 200: pending },
    errors: { 403: ['auth.forbidden'] }
}

export const create: RouteDoc = {
    id: 'createInvitation',
    summary: 'Invite an email address. The link is answered this once, lasts 7 days and is taken once.',
    caller: 'member',
    answers: { 201: created },
    errors: {
        403: [
            'auth.forbidden',
            'auth.step_up_required',
            'auth.passkey_required',
            'auth.passkey_unavailable',
            'invitation.refused'
        ],
        409: ['invitation.already_member', 'invitation.already_invited', 'invitation.limit']
    }
}

export const withdraw: RouteDoc = {
    id: 'withdrawInvitation',
    summary: 'Withdraw an open invitation.',
    caller: 'member',
    answers: { 204: null },
    errors: { 403: ['auth.forbidden'], 404: ['not_found'] }
}

export const open: RouteDoc = {
    id: 'viewInvitation',
    summary: 'What an invitation link offers the signed-in person.',
    caller: 'session',
    answers: { 200: offer },
    errors: { 403: ['invitation.other_address'], 404: ['invitation.unusable'], 429: ['rate_limited'] }
}

export const accept: RouteDoc = {
    id: 'acceptInvitation',
    summary: 'Become a member by an invitation link.',
    caller: 'session',
    answers: { 200: joined },
    errors: {
        403: ['invitation.other_address'],
        404: ['invitation.unusable'],
        409: ['invitation.already_member', 'invitation.organization_full'],
        429: ['rate_limited']
    }
}
