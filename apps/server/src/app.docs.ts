// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod'
import { anyObject, type RouteDoc } from './api-docs.ts'

export const runtime = z.strictObject({
    version: z.string(),
    baseUrl: z.string(),
    edition: z.string(),
    configSchemaVersion: z.int(),
    // Both are left out by a server that has no sign-in set up.
    setupRequired: z.boolean().optional(),
    auth: z
        .strictObject({
            providers: z.array(z.strictObject({ id: z.string(), name: z.string() })),
            passkey: z.boolean()
        })
        .optional()
})

export const meta: RouteDoc = {
    id: 'getMeta',
    summary: 'What the dashboard needs before anyone signs in.',
    caller: 'anyone',
    answers: { 200: runtime }
}

export const configSchema: RouteDoc = {
    id: 'getProjectConfigSchema',
    summary: 'The JSON Schema of the project configuration document.',
    caller: 'anyone',
    answers: { 200: anyObject },
    contentType: 'application/schema+json'
}

export const openapi: RouteDoc = {
    id: 'getOpenApiDocument',
    summary: 'This document.',
    caller: 'anyone',
    answers: { 200: anyObject }
}
