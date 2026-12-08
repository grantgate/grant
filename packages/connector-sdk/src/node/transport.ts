// SPDX-License-Identifier: Apache-2.0
// Transport for the Node edition (.plan/13 §7.1 steps 4–7): resolves A and AAAA once, and connects to the
// address SafeFetch checked, sending the original hostname as Host and SNI. Nothing resolves the name a
// second time, so a DNS answer that changes between the check and the connect (rebinding) is not used.

import { lookup } from 'node:dns/promises'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { LookupFunction } from 'node:net'
import { formatAddress } from '../egress/ip.ts'
import { normalizeHost } from '../egress/policy.ts'
import type { Transport, TransportRequest, TransportResponse } from '../egress/safe-fetch.ts'
import { ConnectorError } from '../errors.ts'

export interface NodeTransportOptions {
    /** Default 5 s (13 §7.1 step 7). */
    connectTimeoutMs?: number
    /** From connected to response headers; default 10 s. Stops slow-header (slowloris) servers. */
    headersTimeoutMs?: number
    /** For tests: answer DNS without the network. */
    resolve?: (hostname: string) => Promise<string[]>
    /** For tests: trust a local certificate authority. */
    ca?: string
}

const failure = (code: 'unavailable' | 'timeout', message: string, connected: boolean) =>
    new ConnectorError(code, message, { retryable: true, sentToProvider: connected ? 'unknown' : 'no' })

function toHeaders(message: IncomingMessage): Headers {
    const headers = new Headers()

    for (const [name, value] of Object.entries(message.headers)) {
        for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
            headers.append(name, item)
        }
    }

    return headers
}

export function createNodeTransport(options: NodeTransportOptions = {}): Transport {
    const connectTimeoutMs = options.connectTimeoutMs ?? 5_000
    const headersTimeoutMs = options.headersTimeoutMs ?? 10_000

    return {
        async resolve(hostname) {
            try {
                if (options.resolve) {
                    return await options.resolve(hostname)
                }

                return (await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address)
            } catch {
                throw new ConnectorError('unavailable', `Could not resolve ${hostname}.`, {
                    retryable: true,
                    sentToProvider: 'no',
                    hint: 'Check the host name, and that Grant’s DNS can resolve it.'
                })
            }
        },

        send(request: TransportRequest): Promise<TransportResponse> {
            const { url, address } = request

            if (!address) {
                return Promise.reject(new Error('The Node transport connects only to a checked address.'))
            }

            const pinned = formatAddress(address)
            const host = normalizeHost(url.hostname)
            const https = url.protocol === 'https:'
            // Every connection lookup answers with the checked address, whatever it is asked.
            const pin: LookupFunction = (_hostname, lookupOptions, callback) => {
                if (lookupOptions.all) {
                    ;(callback as (error: null, addresses: { address: string; family: number }[]) => void)(
                        null,
                        [{ address: pinned, family: address.family }]
                    )
                } else {
                    callback(null, pinned, address.family)
                }
            }

            return new Promise((resolve, reject) => {
                let connected = false
                let settled = false
                const fail = (error: ConnectorError) => {
                    if (!settled) {
                        settled = true
                        reject(error)
                    }

                    outgoing.destroy()
                }
                const headers: Record<string, string> = {}

                request.headers.forEach((value, name) => {
                    headers[name] = value
                })

                if (request.body) {
                    headers['content-length'] = String(request.body.length)
                }

                const outgoing = (https ? httpsRequest : httpRequest)({
                    method: request.method,
                    hostname: host,
                    port: url.port || (https ? 443 : 80),
                    path: `${url.pathname}${url.search}`,
                    headers,
                    lookup: pin,
                    // A fresh socket per request: a pooled one may point at an address checked for another host.
                    agent: false,
                    ...(https && { servername: host, ...(options.ca && { ca: options.ca }) })
                })
                const connectTimer = setTimeout(
                    () => fail(failure('timeout', `Could not connect to ${host} in time.`, false)),
                    connectTimeoutMs
                )
                let headersTimer: ReturnType<typeof setTimeout> | undefined
                const onAbort = () => fail(failure('timeout', `${host} did not answer in time.`, connected))

                request.signal.addEventListener('abort', onAbort, { once: true })

                outgoing.on('socket', (socket) => {
                    socket.once(https ? 'secureConnect' : 'connect', () => {
                        connected = true
                        clearTimeout(connectTimer)
                        headersTimer = setTimeout(
                            () => fail(failure('timeout', `${host} did not send a response in time.`, true)),
                            headersTimeoutMs
                        )
                    })
                })

                outgoing.on('response', (incoming) => {
                    clearTimeout(connectTimer)
                    clearTimeout(headersTimer)
                    settled = true
                    request.signal.removeEventListener('abort', onAbort)
                    // The total timeout still applies while the body is read.
                    request.signal.addEventListener('abort', () => incoming.destroy(request.signal.reason), {
                        once: true
                    })
                    resolve({
                        status: incoming.statusCode ?? 0,
                        statusText: incoming.statusMessage ?? '',
                        headers: toHeaders(incoming),
                        body: incoming,
                        cancel: () => incoming.destroy()
                    })
                })

                outgoing.on('error', (error: NodeJS.ErrnoException) => {
                    clearTimeout(connectTimer)
                    clearTimeout(headersTimer)
                    fail(
                        failure(
                            'unavailable',
                            `Could not reach ${host}${error.code ? ` (${error.code})` : ''}.`,
                            connected
                        )
                    )
                })

                outgoing.end(request.body)
            })
        }
    }
}
