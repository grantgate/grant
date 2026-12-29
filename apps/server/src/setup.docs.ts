// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod'
import { type RouteDoc, VIEWER_PARAMETER } from './api-docs.ts'

export const open = z.strictObject({ expiresAt: z.iso.datetime() })
export const completed = z.strictObject({ organization: z.strictObject({ id: z.string() }) })

export const setupState: RouteDoc = {
    id: 'getSetup',
    summary: 'Check a setup token, and say when it expires.',
    caller: 'setup',
    answers: { 200: open }
}

export const completeSetup: RouteDoc = {
    id: 'completeSetup',
    summary: 'Create the first organization of a new instance.',
    caller: 'setupSignedIn',
    headers: [VIEWER_PARAMETER],
    answers: { 201: completed },
    errors: {
        409: ['auth.session_changed', 'setup.passkey_required', 'setup.slug_taken'],
        422: ['setup.invalid_organization']
    }
}
