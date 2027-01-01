// SPDX-License-Identifier: Apache-2.0

import { z } from 'zod'
import type { RouteDoc } from './api-docs.ts'

/** What may be shown of a value: never the value. */
export const secret = z.strictObject({
    id: z.string().describe('Another one when a name is deleted and set again.'),
    connectionId: z.string(),
    name: z.string(),
    version: z.int(),
    fingerprint: z.string(),
    updatedAt: z.iso.datetime(),
    updatedBy: z.string().nullable(),
    updatedByName: z
        .string()
        .nullable()
        .describe('The name the account that set it chose for itself, or null where it has none or is gone.'),
    updatedByEmail: z
        .string()
        .nullable()
        .describe(
            'Its address, only to who may manage access to the project and where the account has proved it.'
        )
})

const change = z.enum(['allowed', 'step_up', 'protected'])

/** A connection a project may keep values for, as the values would be sent from it now. */
const connection = z.strictObject({
    id: z.string(),
    name: z.string(),
    keeps: z
        .enum(['value', 'address'])
        .describe(
            'What a value kept for it is. `value`: actions send it to the address of the connection. `address`: it is itself where webhook channels post, so it takes a project admin, or an owner or admin of the organization, whatever is protected.'
        ),
    address: z
        .string()
        .nullable()
        .describe('Where its secrets are sent; null where what is kept is the address itself.'),
    rowVersion: z
        .int()
        .describe(
            'Send it back with a value: nothing is saved where the connection changed since, so `address`, where there is one, is still the one you saw.'
        ),
    secrets: z.array(z.string()).describe('The names the connection keeps a secret of itself.'),
    allowed: z
        .boolean()
        .describe(
            'False: this project may no longer use it, so what is kept for it is sent nowhere. Such a value can be deleted, not set.'
        ),
    change: change
        .optional()
        .describe(
            'Of `keeps: address` only: whether you may set or delete a webhook URL here, under any name, whether or not `places` lists it. As `change` of a place.'
        )
})

const place = z.strictObject({
    connectionId: z.string(),
    name: z.string(),
    change: change.describe(
        'Whether you may set or delete the value here: `step_up` after a passkey confirmation; `protected` not at all, as it takes a project admin: a name that reaches a protected environment, and every address of a webhook channel.'
    )
})

export const secrets = z.strictObject({
    items: z.array(secret),
    connections: z.array(connection),
    places: z
        .array(place)
        .describe(
            'Each connection and name that a value is kept of, that an action reads, or that a webhook channel posts to.'
        )
})

const WRITE_REFUSALS = [
    'auth.forbidden',
    'auth.passkey_required',
    'auth.passkey_unavailable',
    'auth.step_up_required'
]

export const list: RouteDoc = {
    id: 'listProjectSecrets',
    summary:
        'The secret values a project keeps, without the values: for each, its connection, version, fingerprint and who set it when. With the connections they can be kept for, and whether you may change them.',
    caller: 'member',
    answers: { 200: secrets },
    answerHeaders: ['cache-control'],
    errors: { 403: ['auth.forbidden'], 404: ['not_found'] }
}

export const set: RouteDoc = {
    id: 'setProjectSecret',
    summary:
        'Set or replace a value a project keeps for one connection. It cannot be read again. For a connection that sends it (`keeps: value`) it goes only to that connection’s address, and a name that an action can read on the way to a protected environment takes a project admin and a passkey confirmation from the last 5 minutes. For a chat connection (`keeps: address`) it is where the webhook channels of that name post: it must be such an address, always takes a project admin, and takes the confirmation while any environment of the project is protected.',
    caller: 'member',
    answers: { 200: secret },
    errors: {
        403: [...WRITE_REFUSALS, 'secret.connection_not_allowed'],
        404: ['not_found'],
        409: ['connection.changed', 'project.archived', 'secret.changed'],
        422: [
            'secret.connection_unsupported',
            'secret.invalid_address',
            'secret.limit',
            'secret.name_reserved',
            'validation.failed'
        ]
    }
}

export const remove: RouteDoc = {
    id: 'deleteProjectSecret',
    summary:
        'Delete a value a project keeps, as you saw it. Refused while the published configuration reads it, by an action or as the address of a webhook channel, and the connection keeps no secret of the name. It is guarded as when it is set.',
    caller: 'member',
    query: [
        { name: 'id', description: 'The id of the value you saw.', required: true },
        { name: 'version', description: 'The version you saw.', required: true },
        { name: 'fingerprint', description: 'The fingerprint you saw.', required: true }
    ],
    answers: { 204: null },
    errors: {
        403: WRITE_REFUSALS,
        404: ['not_found'],
        409: ['project.archived', 'secret.changed', 'secret.in_use'],
        422: ['validation.failed']
    }
}
