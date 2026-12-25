// SPDX-License-Identifier: Apache-2.0

import { ACTION_STYLES, RELEASE_STATUSES } from '@grantgate/config-model'
import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'

const named = { id: z.string(), name: z.string() }

export const pressed = z.strictObject({
    link: z.strictObject({ id: z.string(), expiresAt: z.iso.datetime() }),
    organizationId: z.string(),
    requester: z.strictObject({ ...named, email: z.string() }),
    project: z.strictObject({ ...named, slug: z.string() }),
    release: z.strictObject({
        id: z.string(),
        tag: z.string(),
        version: z.string(),
        type: z.string(),
        status: z.enum(RELEASE_STATUSES),
        revision: z.int()
    }),
    /** The release's revision when the button was posted. */
    pressedRevision: z.int(),
    configRevisionId: z.string().nullable(),
    action: z.strictObject({ id: z.string(), label: z.string(), style: z.enum(ACTION_STYLES) }).nullable(),
    environment: z.strictObject({ ...named, protected: z.boolean() }).nullable(),
    outdated: z.enum(['release_changed', 'action_unavailable', 'config_invalid']).nullable()
})

export const link: RouteDoc = {
    id: 'getChatLink',
    summary: 'What the link from a button on a chat card asks to run. Opening it starts nothing.',
    caller: 'member',
    answers: { 200: pressed },
    errors: { 404: ['link.invalid', 'not_found'], 410: ['link.expired'] }
}
