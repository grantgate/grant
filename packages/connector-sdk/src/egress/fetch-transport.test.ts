// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest'
import { told } from '../told.fixtures.ts'
import { createFetchTransport as create } from './fetch-transport.ts'

const request = (method: string, body?: Uint8Array) => ({
    url: new URL('https://api.example.com/x'),
    method,
    headers: new Headers(),
    ...(body && { body }),
    addresses: [],
    signal: new AbortController().signal
})

const createFetchTransport: typeof create = (fetchImpl) => ({ send: told(create(fetchImpl).send) })

describe('createFetchTransport', () => {
    it('reports a request fetch refuses as the caller’s mistake, before sending', async () => {
        const fetchImpl = vi.fn(async () => new Response('ok'))

        await expect(
            createFetchTransport(fetchImpl).send(request('GET', new TextEncoder().encode('x')))
        ).rejects.toMatchObject({
            code: 'invalid_request',
            options: { retryable: false, sentToProvider: 'no' },
            message:
                'The request to api.example.com is not valid: its method, headers or body cannot be sent.',
            cause: expect.any(TypeError)
        })
        expect(fetchImpl).not.toHaveBeenCalled()
    })

    it('reports a network failure as unavailable, which may have been sent', async () => {
        const transport = createFetchTransport(async () => {
            throw new TypeError('Network connection lost')
        })

        await expect(transport.send(request('POST', new TextEncoder().encode('x')))).rejects.toMatchObject({
            code: 'unavailable',
            options: { retryable: true, sentToProvider: 'unknown' }
        })
    })
})
