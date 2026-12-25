// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod'
import type { Errors, RouteDoc } from './api-docs.ts'

const mapping = z.strictObject({ project: z.string(), artifactField: z.record(z.string(), z.string()) })
const repositories = z.record(z.string(), mapping)
/** The secret's value is never answered. */
const secret = z.strictObject({ version: z.int(), fingerprint: z.string(), updatedAt: z.iso.datetime() })

export const settings = z.strictObject({
    repositories,
    /** False: what is saved cannot be read, and saving replaces it. */
    readable: z.boolean(),
    secret: secret.nullable()
})

/** Owners of the organization the route serves, and nobody else. */
const owners: Errors = { 403: ['auth.forbidden'], 404: ['not_found'] }

export const read: RouteDoc = {
    id: 'getLegacyReleaseSettings',
    summary: 'The settings of the older release route. Owners of the organization only.',
    caller: 'member',
    answers: { 200: settings },
    /** Of the repositories: what a save sends back as If-Match. */
    answerHeaders: ['ETag'],
    errors: owners
}

export const save: RouteDoc = {
    id: 'saveLegacyReleaseRepositories',
    summary: 'Replace the repositories of the older release route. Owners of the organization only.',
    caller: 'member',
    answers: { 200: z.strictObject({ repositories }) },
    headers: [
        {
            name: 'If-Match',
            description:
                'The ETag that reading the settings answered, so that nobody undoes a save they have not seen.',
            required: true
        }
    ],
    answerHeaders: ['ETag'],
    errors: {
        ...owners,
        400: ['validation.failed'],
        412: ['legacy_shim.changed'],
        428: ['legacy_shim.changed']
    },
    refusalHeaders: [
        { status: 412, code: 'legacy_shim.changed', name: 'ETag' },
        { status: 428, code: 'legacy_shim.changed', name: 'ETag' }
    ]
}

export const saveSecret: RouteDoc = {
    id: 'setLegacyReleaseSecret',
    summary:
        'Set the shared secret that pipelines send to the older release route. Owners only, with a passkey confirmation from the last 5 minutes.',
    caller: 'member',
    answers: { 200: z.strictObject({ secret }) },
    errors: {
        ...owners,
        403: ['auth.forbidden', 'auth.passkey_required', 'auth.passkey_unavailable', 'auth.step_up_required'],
        409: ['legacy_shim.changed']
    }
}
