// SPDX-License-Identifier: Apache-2.0
// What the routes of a project's secrets answer when they do not do what was asked. Nothing here takes or
// repeats anything the caller sent.

import type { ProjectRow } from '@grantgate/db'
import { said, type Words } from '@grantgate/words'
import type { Context } from 'hono'
import { MAX_SECRET_BYTES } from './connections.ts'
import { problem } from './problem.ts'

/** One value at its largest, with the same room to escape it that a connection's body has. */
export const BODY_LIMIT = 2 * MAX_SECRET_BYTES + 64 * 1024

export const tooLarge = (c: Context) =>
    problem(c, {
        status: 413,
        code: 'request.too_large',
        ...said('request.too_large.secret', {
            params: { max: BODY_LIMIT / 1024 },
            title: 'Body too large',
            detail: `A request that sets a secret may be at most ${BODY_LIMIT / 1024} KB.`
        })
    })

export const badName = (c: Context) =>
    problem(c, {
        status: 422,
        code: 'validation.failed',
        ...said('validation.failed.secret_name', {
            title: 'Invalid secret name',
            detail: 'A name is at most 64 upper-case letters, digits and _, and starts with a letter, such as API_TOKEN.'
        })
    })

export const noProject = (c: Context) =>
    problem(c, {
        status: 404,
        code: 'not_found',
        ...said('not_found.secret_project', {
            title: 'Project not found',
            detail: 'There is no such project in this organization.'
        })
    })

export const noConnection = (c: Context) =>
    problem(c, {
        status: 404,
        code: 'not_found',
        ...said('not_found.connection', {
            title: 'Connection not found',
            detail: 'There is no such connection in this organization.'
        })
    })

export const noValue = (c: Context) =>
    problem(c, {
        status: 404,
        code: 'not_found',
        ...said('not_found.secret', {
            title: 'Secret not found',
            detail: 'The project keeps no value of this name for this connection.'
        })
    })

export const archived = (c: Context, project: ProjectRow) =>
    problem(c, {
        status: 409,
        code: 'project.archived',
        ...said('project.archived.secret', {
            params: { slug: project.slug },
            title: 'Project archived',
            detail: `Project ${project.slug} is archived, so its secrets cannot be changed. Restore it first.`
        })
    })

export const actionReads = (c: Context, name: string) =>
    problem(c, {
        status: 409,
        code: 'secret.in_use',
        ...said('secret.in_use', {
            params: { name },
            title: 'Secret in use',
            detail: `The published configuration reads ${name} through this connection, and the connection keeps none of that name, so runs would fail. Publish without it, or give the connection that secret, then delete this value.`
        })
    })

export const channelPostsThere = (c: Context, name: string) =>
    problem(c, {
        status: 409,
        code: 'secret.in_use',
        ...said('secret.in_use_by_channel', {
            params: { name },
            title: 'Secret in use',
            detail: `A published channel posts to the address under ${name} through this connection, and the connection keeps none of that name, so its cards would not be sent. Publish without that channel, or give the connection that secret, then delete this value.`
        })
    })

/** The name has passed the rule for names and is one the connector declares, so it may be said. */
export const nameReserved = (c: Context, name: string) =>
    problem(c, {
        status: 422,
        code: 'secret.name_reserved',
        ...said('secret.name_reserved', {
            params: { name },
            title: 'Name the connection keeps for itself',
            detail: `${name} is a secret of the connection itself, so a project keeps no value of it. Give the channel another name for its address.`
        })
    })

/** Says what to copy from where, in the connector's words, and nothing of the text that was sent. */
export function notAnAddress(c: Context, from: { hint: string; words?: Words }) {
    const text = said('secret.invalid_address', {
        title: 'Not a webhook address',
        message: 'This is not a webhook URL the channel can post to, so nothing was saved.'
    })

    return problem(c, {
        status: 422,
        code: 'secret.invalid_address',
        title: text.title,
        detail: text.message,
        hint: from.hint,
        words: { message: [text.words], hint: [from.words ?? { english: from.hint }] }
    })
}

export const changed = (c: Context) =>
    problem(c, {
        status: 409,
        code: 'secret.changed',
        ...said('secret.changed', {
            title: 'Changed since you read it',
            detail: 'This value was set, replaced or removed after you read it, so nothing was changed.',
            hint: 'Read the secrets again, then make your change.'
        })
    })

/** `posted`: what is kept for the connection is itself the address, and the connection shows none. */
export const connectionChanged = (c: Context, posted: boolean) =>
    problem(c, {
        status: 409,
        code: 'connection.changed',
        ...(posted
            ? said('connection.changed.secret_address', {
                  title: 'The connection changed',
                  detail: 'The connection changed after you read it, so nothing was saved.',
                  hint: 'Read the secrets again, then save again.'
              })
            : said('connection.changed.secret', {
                  title: 'The connection changed',
                  detail: 'The connection changed after you read it, and its address may be another now, so nothing was saved.',
                  hint: 'Check the address of the connection, then save again.'
              }))
    })

/** What is said of a part of a request that is wrong: never anything that was sent. */
export const WRONG = {
    value: said('secret.invalid.value', {
        params: { max: MAX_SECRET_BYTES / 1024 },
        message: `A value is text of 1 character to ${MAX_SECRET_BYTES / 1024} KB, without half of a surrogate pair.`
    }),
    connectionRowVersion: said('secret.invalid.connection', {
        message: 'Send the rowVersion of the connection as you saw it.'
    }),
    replaces: said('secret.invalid.replaces', {
        message:
            'Send null for a name with no value, or the id, version and fingerprint of the value you saw.'
    }),
    body: said('secret.invalid.body', { message: 'Send only value, connectionRowVersion and replaces.' })
}

export const invalid = (c: Context, errors: unknown[]) =>
    problem(c, {
        status: 422,
        code: 'validation.failed',
        ...said('validation.failed.secret', {
            title: 'Invalid secret',
            detail: 'Nothing was changed. Correct what is named under errors.'
        }),
        errors
    })
