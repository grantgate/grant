// SPDX-License-Identifier: Apache-2.0

import {
    EXECUTOR_KINDS,
    EXPORT_KINDS,
    exportEnvelopeSchema,
    placeholderSchema
} from '@grantgate/config-model'
import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'
import { draftState, issues } from './project-config.docs.ts'
import { project } from './projects.docs.ts'

const names = z.array(z.string())
const principals = { roles: names, users: names, groups: names }

/** What to look at before importing: what runs where, who may, and where it calls. */
export const risks = z.strictObject({
    executors: z.array(
        z.strictObject({
            action: z.string(),
            label: z.string(),
            kind: z.enum(EXECUTOR_KINDS),
            target: z.string().nullable(),
            repo: z.string().nullable(),
            environments: names,
            danger: z.boolean()
        })
    ),
    hosts: names,
    runners: z.array(z.strictObject({ action: z.string(), ...principals })),
    approvers: z.array(
        z.strictObject({ scope: z.enum(['action', 'environment']), id: z.string(), ...principals })
    ),
    unconfirmed: z.array(z.strictObject({ action: z.string(), environment: z.string() })),
    hidingRules: z.array(z.strictObject({ rule: z.string(), hides: names })),
    webhooks: z.array(z.strictObject({ channel: z.string(), secret: z.string() })),
    remoteOptions: z.array(
        z.strictObject({
            action: z.string(),
            input: z.string(),
            connection: z.string().nullable(),
            path: z.string()
        })
    )
})

const [connectionPlaceholder, valuePlaceholder] = placeholderSchema.options
const used = { name: z.string(), uses: names }
const envelope = exportEnvelopeSchema.shape

export const importSummary = z.strictObject({
    // Null where the file is too wrong to say.
    kind: z.enum(EXPORT_KINDS).nullable(),
    metadata: envelope.metadata.unwrap().nullable(),
    docs: envelope.docs.unwrap().nullable(),
    project: z.strictObject({ slug: z.string(), name: z.string() }).nullable(),
    placeholders: z.array(z.union([connectionPlaceholder.extend(used), valuePlaceholder.extend(used)])),
    secrets: envelope.secrets.unwrap(),
    risks: risks.nullable(),
    errors: issues,
    warnings: issues
})

export const imported = z.strictObject({
    project,
    draft: draftState,
    unboundConnections: names,
    secrets: names,
    errors: issues,
    warnings: issues
})

export const checkImport: RouteDoc = {
    id: 'checkProjectImport',
    summary: 'Say what importing an export would make, and what it needs.',
    caller: 'member',
    answers: { 200: importSummary },
    errors: { 403: ['auth.forbidden'], 429: ['rate_limited'] },
    refusalHeaders: [{ status: 429, code: 'rate_limited', name: 'Retry-After' }]
}

export const importProject: RouteDoc = {
    id: 'importProject',
    summary: 'Create a project with a draft from an export.',
    caller: 'member',
    answers: { 201: imported },
    answerHeaders: ['ETag'],
    errors: {
        403: ['auth.forbidden'],
        409: ['project.slug_taken'],
        422: ['import.invalid', 'import.risks_not_reviewed', 'import.unbound'],
        429: ['rate_limited']
    },
    refusalHeaders: [{ status: 429, code: 'rate_limited', name: 'Retry-After' }]
}
