// SPDX-License-Identifier: Apache-2.0

import { CONNECTION_STATUSES, EXECUTOR_KINDS } from '@grantgate/config-model'
import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'

const help = { label: z.string(), help: z.string(), required: z.boolean().optional() }

export const kind = z.strictObject({
    kind: z.string(),
    name: z.string(),
    version: z.string(),
    capabilities: z.array(z.enum(['scm', 'executor', 'notifier', 'inbound', 'release_source'])),
    executorKinds: z.array(z.enum(EXECUTOR_KINDS)),
    // What a form to set one up asks for; null when it cannot be set up from the dashboard.
    connection: z
        .strictObject({
            fields: z.array(
                z.strictObject({
                    key: z.string(),
                    ...help,
                    type: z.enum(['text', 'url', 'number', 'list', 'choice']),
                    options: z.array(z.string()).optional(),
                    example: z.string().optional(),
                    sendsSecrets: z.array(z.string()).optional()
                })
            ),
            secrets: z.array(
                z.strictObject({ name: z.string(), ...help, multiline: z.boolean().optional() })
            ),
            otherSecrets: z.strictObject({ help: z.string() }).optional(),
            endpoint: z.strictObject({ help: z.string() }).optional(),
            setup: z.strictObject({ kind: z.literal('form') })
        })
        .nullable()
})

export const connection = z.strictObject({
    id: z.string(),
    kind: z.string(),
    kindName: z.string(),
    name: z.string(),
    config: z.record(z.string(), z.unknown()),
    status: z.enum(CONNECTION_STATUSES),
    statusDetail: z.string().nullable(),
    connectorVersion: z.string(),
    lastCheckedAt: z.iso.datetime().nullable(),
    rowVersion: z.int(),
    createdBy: z.string().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    // Where the service sends this connection's events; null for a connector that takes none.
    hookUrl: z.string().nullable(),
    // Never a value: which secrets are kept, and which version of each.
    secrets: z.array(
        z.strictObject({
            name: z.string(),
            version: z.int(),
            fingerprint: z.string(),
            updatedAt: z.iso.datetime()
        })
    )
})

export const tested = z.strictObject({
    status: z.enum(['ok', 'degraded', 'error']),
    checks: z.array(
        z.strictObject({ id: z.string(), status: z.enum(['ok', 'warn', 'fail']), message: z.string() })
    ),
    checkedAt: z.iso.datetime(),
    // False when the connection changed while it was tested, so the result was not stored.
    recorded: z.boolean(),
    connection: connection.optional()
})

export const kindList = z.strictObject({ items: z.array(kind) })
export const connectionList = z.strictObject({ items: z.array(connection) })

export const kinds: RouteDoc = {
    id: 'listConnectionKinds',
    summary: 'The kinds of connection this server has.',
    caller: 'member',
    answers: { 200: kindList }
}

export const list: RouteDoc = {
    id: 'listConnections',
    summary: "The organization's connections.",
    caller: 'member',
    answers: { 200: connectionList }
}

export const one: RouteDoc = {
    id: 'getConnection',
    summary: 'One connection.',
    caller: 'member',
    answers: { 200: connection },
    errors: { 404: ['not_found'] }
}

export const create: RouteDoc = {
    id: 'createConnection',
    summary: 'Create a connection.',
    caller: 'member',
    answers: { 201: connection },
    errors: { 403: ['auth.forbidden'], 409: ['connection.name_taken'] }
}

export const update: RouteDoc = {
    id: 'updateConnection',
    summary: 'Change a connection.',
    caller: 'member',
    answers: { 200: connection },
    errors: {
        403: ['auth.forbidden'],
        404: ['not_found'],
        409: ['connection.changed', 'connection.name_taken']
    }
}

export const test: RouteDoc = {
    id: 'testConnection',
    summary: 'Test a connection against its provider.',
    caller: 'member',
    answers: { 200: tested },
    errors: {
        403: ['auth.forbidden'],
        404: ['not_found'],
        409: ['connection.disabled'],
        422: ['connection.untestable'],
        429: ['connection.test_limited'],
        503: ['connection.test_interrupted']
    }
}

export const remove: RouteDoc = {
    id: 'deleteConnection',
    summary: 'Delete a connection that nothing uses.',
    caller: 'member',
    answers: { 204: null },
    errors: { 403: ['auth.forbidden'], 404: ['not_found'], 409: ['connection.in_use'] }
}
