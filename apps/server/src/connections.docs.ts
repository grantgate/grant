// SPDX-License-Identifier: Apache-2.0

import { CONNECTION_STATUSES, EXECUTOR_KINDS, RESULT_MODES, SOURCE_KINDS } from '@grantgate/config-model'
import type { JsonValue } from '@grantgate/connector-sdk'
import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'
import { joinedWords, words } from './words.docs.ts'

const help = { label: z.string(), help: z.string(), required: z.boolean().optional() }

/** Any JSON value: it is the connector's own, and passed on as declared. */
const declared = z.custom<JsonValue>().optional()
const setting = { key: z.string(), ...help, default: declared }

const executorField = z.strictObject({
    ...setting,
    type: z.enum(['text', 'number', 'boolean', 'choice', 'map']),
    example: declared,
    options: z.array(z.string()).optional(),
    multiline: z.boolean().optional(),
    template: z.boolean().optional().describe('Takes `{{ … }}` templates; a `map` takes them in its texts.'),
    secrets: z.enum(['allowed', 'required']).optional(),
    fromSource: z
        .strictObject({
            kind: z.enum(SOURCE_KINDS),
            field: z.enum(['repo', 'defaultBranch']),
            matching: z.enum(['repo']).optional()
        })
        .optional()
        .describe(
            'Left out, the document’s `sources` give it: the `field` of the first source of this `kind`; with `matching`, of the first whose own field of that name is, ignoring case, the setting of that name, written or given. A `required` setting is needed only where no source gives it.'
        ),
    lookup: z
        .strictObject({ resource: z.string(), params: z.record(z.string(), z.string()).optional() })
        .optional()
        .describe(
            'The lookup of the connection that offers values. `params` names, for each of its params, the setting it is: as written, or as that setting’s `fromSource` gives it.'
        ),
    when: z.strictObject({ key: z.string(), is: z.array(z.string()) }).optional()
})

const executor = z.strictObject({
    kind: z.enum(EXECUTOR_KINDS),
    name: z.string(),
    description: z.string(),
    mapping: z.strictObject({
        target: z.enum(['inputs', 'body', 'parameters', 'variables', 'none']),
        valueType: z.enum(['string', 'json']),
        maxKeys: z
            .int()
            .optional()
            .describe('The most keys sent, among them those of `adds` that the action does not turn off.'),
        adds: z
            .array(z.strictObject({ key: z.string(), setting: z.string() }))
            .optional()
            .describe(
                'The keys Grant adds to the mapping by itself, each unless the boolean `setting` of the executor is `false`.'
            ),
        secretsAllowed: z.enum(['none', 'headers_auth']),
        lookup: z
            .strictObject({ resource: z.string(), params: z.record(z.string(), z.string()).optional() })
            .optional()
            .describe(
                'The lookup of the connection that offers the keys the target takes, to suggest them and to check a mapping against. `params` names, for each of its params, needed or optional, the setting it is.'
            )
    }),
    resultModes: z.array(z.enum(RESULT_MODES)),
    defaultResultMode: z.enum(RESULT_MODES),
    supportsCancel: z.boolean(),
    supportsStatus: z.boolean(),
    correlation: z.enum(['run_details', 'title_marker', 'none']),
    snippet: z.boolean(),
    settings: z
        .array(
            z.union([
                executorField,
                z.strictObject({
                    ...setting,
                    type: z.enum(['group', 'list']),
                    fields: z.array(executorField)
                })
            ])
        )
        .optional()
        .describe(
            'The settings of an action’s `executor.config`, in the order a form asks them; a `group` is an object of `fields` and a `list` a list of such objects. Edit as JSON, and keep, what is not declared: the whole config where this is absent, another key, or a value of another shape.'
        )
})

const explained = z.strictObject({ help: z.string(), helpWords: words.optional() })

export const kind = z.strictObject({
    kind: z.string(),
    name: z.string(),
    version: z.string(),
    capabilities: z.array(z.enum(['scm', 'executor', 'notifier', 'inbound', 'release_source'])),
    executorKinds: z.array(z.enum(EXECUTOR_KINDS)),
    executors: z.array(executor),
    // What a form to set one up asks for; null when it cannot be set up from the dashboard.
    connection: z
        .strictObject({
            fields: z.array(
                z.strictObject({
                    key: z.string(),
                    ...help,
                    helpWords: words.optional(),
                    type: z.enum(['text', 'url', 'number', 'list', 'choice']),
                    options: z.array(z.string()).optional(),
                    example: z.string().optional(),
                    sendsSecrets: z.array(z.string()).optional()
                })
            ),
            secrets: z.array(
                z.strictObject({
                    name: z.string(),
                    ...help,
                    helpWords: words.optional(),
                    multiline: z.boolean().optional()
                })
            ),
            otherSecrets: explained.optional(),
            endpoint: explained.optional(),
            setup: z.strictObject({ kind: z.literal('form') }),
            keepsAddresses: z
                .boolean()
                .optional()
                .describe('Projects may keep, of their own, the addresses its webhook channels post to.')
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
    statusWords: z.union([words, joinedWords]).optional(),
    connectorVersion: z.string(),
    lastCheckedAt: z.iso.datetime().nullable(),
    rowVersion: z.int(),
    createdBy: z.string().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    everyProject: z.boolean().describe('Every project may use it, also one that is created later.'),
    projectIds: z
        .array(z.string())
        .nullable()
        .optional()
        .describe('For owners and admins: the projects that may use it, null for every project.'),
    protectedOnly: z.boolean().describe('Its actions are sent only to protected environments.'),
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
        z.strictObject({
            id: z.string(),
            status: z.enum(['ok', 'warn', 'fail']),
            message: z.string(),
            words: z.union([words, joinedWords]).optional()
        })
    ),
    checkedAt: z.iso.datetime(),
    // False when the connection changed while it was tested, so the result was not stored.
    recorded: z.boolean(),
    connection: connection.optional()
})

export const kindList = z.strictObject({
    items: z.array(kind),
    localExecutors: z
        .array(executor)
        .describe('Executor kinds that this server runs itself, with no connection.')
})
export const connectionList = z.strictObject({
    items: z.array(
        connection.extend({
            projectMayUse: z
                .boolean()
                .optional()
                .describe(
                    'In the list asked with `?project=`, for who configures that project: whether it may use the connection.'
                )
        })
    )
})

export const kinds: RouteDoc = {
    id: 'listConnectionKinds',
    summary: 'The kinds of connection this server has, and what their executors take.',
    caller: 'member',
    answers: { 200: kindList }
}

export const list: RouteDoc = {
    id: 'listConnections',
    summary: "The organization's connections.",
    caller: 'member',
    query: [
        {
            name: 'project',
            description:
                'The id or slug of a project: says of each connection whether it may use it, to who configures it.'
        }
    ],
    answers: { 200: connectionList },
    errors: { 404: ['not_found'] }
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
        403: ['auth.forbidden', 'auth.step_up_required', 'auth.passkey_required', 'auth.passkey_unavailable'],
        404: ['not_found'],
        409: [
            'connection.changed',
            'connection.name_taken',
            'connection.project_secrets',
            'connection.limits_stop_uses'
        ]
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
