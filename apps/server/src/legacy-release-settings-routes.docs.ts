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
    errors: owners
}

export const save: RouteDoc = {
    id: 'saveLegacyReleaseRepositories',
    summary: 'Replace the repositories of the older release route. Owners of the organization only.',
    caller: 'member',
    answers: { 200: z.strictObject({ repositories }) },
    errors: owners
}

export const saveSecret: RouteDoc = {
    id: 'setLegacyReleaseSecret',
    summary:
        'Set the shared secret that pipelines send to the older release route. Owners only, signed in lately.',
    caller: 'member',
    answers: { 200: z.strictObject({ secret }) },
    errors: { ...owners, 403: ['auth.forbidden', 'auth.step_up_required'], 409: ['legacy_shim.changed'] }
}
