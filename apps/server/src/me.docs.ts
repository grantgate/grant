// SPDX-License-Identifier: Apache-2.0

import { VIEWER_HEADER } from '@grantgate/auth'
import { PERMISSIONS } from '@grantgate/config-model'
import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'

export const signedIn = z.strictObject({
    user: z.strictObject({
        id: z.string(),
        email: z.string(),
        name: z.string(),
        isInstanceAdmin: z.boolean()
    }),
    organizations: z.array(z.strictObject({ id: z.string(), name: z.string(), slug: z.string() })),
    // The one this session works in: the chosen one, or the only one there is.
    workingOrganizationId: z.string().nullable(),
    permissions: z.array(z.enum(PERMISSIONS)),
    // The one chosen for this session, which may be none.
    activeOrganizationId: z.string().nullable()
})

export const chosen = z.strictObject({ activeOrganizationId: z.string() })

export const me: RouteDoc = {
    id: 'getMe',
    summary: 'Who is signed in, their organizations and what they may do.',
    caller: 'session',
    answers: { 200: signedIn }
}

export const chooseOrganization: RouteDoc = {
    id: 'chooseOrganization',
    summary: 'Choose the organization to work in.',
    caller: 'session',
    headers: [
        {
            name: VIEWER_HEADER,
            description:
                'The id of the person the request is made for; refused when someone else is signed in.'
        }
    ],
    answers: { 200: chosen },
    errors: { 404: ['not_found'], 409: ['auth.session_changed'] }
}
