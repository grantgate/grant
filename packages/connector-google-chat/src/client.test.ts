// SPDX-License-Identifier: Apache-2.0
// What Google Chat's refusals are said as: each has a name for its message and its advice, and names nothing
// that its English does not.

import { ConnectorError } from '@grantgate/connector-sdk'
import { createTestContext, untold } from '@grantgate/connector-sdk/testing'
import { describe, expect, it } from 'vitest'
import { CHAT_API, ChatClient } from './client.ts'

const error = (status: number, body: object = {}) =>
    new Response(JSON.stringify({ error: body }), { status, headers: { 'content-type': 'application/json' } })

/** What is thrown for a call Google answers with `response`. */
async function refused(operation: string, response: Response) {
    const ctx = createTestContext({
        fakes: [{ url: 'https://chat.googleapis.com', fetch: async () => response }]
    })
    const call = new ChatClient(ctx, undefined).call('GET', `${CHAT_API}/spaces/AAAA`, {
        operation,
        what: 'spaces/AAAA',
        auth: false
    })
    const thrown = await call.then(
        () => undefined,
        (reason: unknown) => reason
    )

    if (!(thrown instanceof ConnectorError)) throw new Error('expected a refusal')

    return thrown
}

describe('a refusal of Google Chat', () => {
    const disabled = { details: [{ reason: 'SERVICE_DISABLED' }] }

    it.each<[string, string, number, object]>([
        ['google_chat.webhook_refused', 'google_chat.webhook', 404, {}],
        ['google_chat.no_app', 'google_chat.post', 404, { message: 'Google Chat app not found.' }],
        ['google_chat.api_disabled', 'google_chat.post', 403, disabled],
        ['google_chat.limiting_for', 'google_chat.post', 429, {}],
        ['google_chat.limiting_for', 'google_chat.post', 403, { status: 'RESOURCE_EXHAUSTED' }],
        ['google_chat.invalid_message', 'google_chat.post', 400, {}],
        ['google_chat.invalid_request', 'google_chat.space', 400, {}],
        ['google_chat.token_not_accepted', 'google_chat.post', 401, {}],
        ['google_chat.may_not_list', 'google_chat.spaces', 403, {}],
        ['google_chat.not_its_message', 'google_chat.update', 403, { message: 'Not the author.' }],
        ['google_chat.no_direct_message', 'google_chat.find_dm', 403, {}],
        ['google_chat.not_member', 'google_chat.post', 403, {}],
        ['google_chat.user_not_found', 'google_chat.find_dm', 404, { message: 'Chat app not found.' }],
        ['google_chat.message_gone', 'google_chat.update', 404, {}],
        ['google_chat.space_not_found', 'google_chat.space', 404, {}],
        ['google_chat.limiting_list', 'google_chat.spaces', 429, {}],
        ['google_chat.invalid_list_request', 'google_chat.spaces', 400, {}],
        ['google_chat.list_not_found', 'google_chat.spaces', 404, {}]
    ])('is named %s', async (id, operation, status, body) => {
        // A direct message not found is an answer, but for an app that is not there.
        const expected = id === 'google_chat.user_not_found' ? 'google_chat.no_app' : id
        const thrown = await refused(operation, error(status, body))
        const { hint, words } = thrown.options

        expect(words).toMatchObject(
            words && 'id' in words
                ? { id: expected }
                : { message: [{ id: expected }], hint: [{ id: expected }] }
        )
        expect(untold({ message: thrown.message, hint, words })).toEqual([])
    })

    const NOT_THE_CHANNEL =
        'This does not come from a channel’s settings. Test the connection again; if it keeps failing, check for a proxy between Grant and chat.googleapis.com that changes requests.'

    it.each<[number, string, string]>([
        [429, 'Google Chat is limiting requests for spaces/AAAA.', 'Test the connection again in a minute.'],
        [400, 'Google Chat refused the request for spaces/AAAA as invalid.', NOT_THE_CHANNEL],
        [404, 'The list of the spaces the app is in was not found in Google Chat.', NOT_THE_CHANNEL]
    ])('advises what fits a list of spaces answered %s', async (status, message, hint) => {
        const thrown = await refused('google_chat.spaces', error(status))

        expect(thrown.message).toBe(message)
        expect(thrown.options.hint).toBe(hint)
    })

    it('names a status it has no sentence of its own for', async () => {
        const thrown = await refused('google_chat.post', error(500))

        expect(thrown.options.words).toMatchObject({
            message: [{ id: 'google_chat.failed', params: { operation: 'google_chat.post', status: 500 } }],
            hint: [{ id: 'provider.unavailable' }]
        })
    })
})
