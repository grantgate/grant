// SPDX-License-Identifier: Apache-2.0
// Transport over the platform's fetch, for the Workers edition (.plan/13 §7.4). Workers cannot pin an
// address, but cannot reach a private network either; SafeFetch still checks scheme, port, userinfo,
// IP literals, metadata hostnames and every redirect itself.

import { said } from '@grantgate/words'
import { ConnectorError } from '../errors.ts'
import { abortError, type Transport, type TransportResponse } from './safe-fetch.ts'

async function* chunks(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncIterable<Uint8Array> {
    for (;;) {
        const { done, value } = await reader.read()

        if (done) {
            return
        }

        yield value
    }
}

export function createFetchTransport(
    fetchImpl: (input: URL, init: RequestInit) => Promise<Response> = (input, init) =>
        // The platform fetch, used only here, behind every SafeFetch check.
        globalThis.fetch(input, init)
): Transport {
    return {
        async send(request): Promise<TransportResponse> {
            const init: RequestInit = {
                method: request.method,
                headers: request.headers,
                ...(request.body && { body: request.body as Uint8Array<ArrayBuffer> }),
                redirect: 'manual',
                signal: request.signal
            }

            // Build it first: a request fetch refuses (a GET with a body, a bad header) is the caller's
            // mistake, not a network failure, and must not be retried.
            try {
                new Request(request.url, init)
            } catch (error) {
                const host = request.url.hostname
                const { message, hint, words } = said('egress.not_sendable', {
                    params: { host },
                    message: `The request to ${host} is not valid: its method, headers or body cannot be sent.`,
                    hint: 'Check the request’s method and body: a GET or HEAD request takes no body.'
                })

                throw new ConnectorError(
                    'invalid_request',
                    message,
                    { retryable: false, sentToProvider: 'no', hint, words },
                    error
                )
            }

            let response: Response

            try {
                response = await fetchImpl(request.url, init)
            } catch {
                // fetch does not say whether the request left before it failed.
                const host = request.url.hostname
                if (request.signal.aborted) throw abortError(request.signal, host, 'unknown')

                const { message, words } = said('egress.unreachable', {
                    params: { host },
                    message: `Could not reach ${host}.`
                })

                throw new ConnectorError('unavailable', message, {
                    retryable: true,
                    sentToProvider: 'unknown',
                    words
                })
            }

            // One reader for reading and cancelling: a stream locked to a reader can only be cancelled
            // through it, and an uncancelled endless body would keep the connection pulling.
            const reader = response.body?.getReader()

            return {
                status: response.status,
                statusText: response.statusText,
                headers: response.headers,
                body: reader ? chunks(reader) : null,
                cancel: () => {
                    reader?.cancel().catch(() => undefined)
                }
            }
        }
    }
}
