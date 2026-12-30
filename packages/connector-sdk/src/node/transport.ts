// SPDX-License-Identifier: Apache-2.0
// Transport for the Node edition (.plan/13 §7.1 steps 4–7): resolves A and AAAA once, and connects to the
// address SafeFetch checked, sending the original hostname as Host and SNI. Nothing resolves the name a
// second time, so a DNS answer that changes between the check and the connect (rebinding) is not used.

import { lookup } from 'node:dns/promises'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { LookupFunction } from 'node:net'
import { said, type Words } from '@grantgate/words'
import { formatAddress, parseAddress } from '../egress/ip.ts'
import { normalizeHost } from '../egress/policy.ts'
import {
    abortError,
    type Transport,
    type TransportRequest,
    type TransportResponse
} from '../egress/safe-fetch.ts'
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

const failure = (
    code: 'unavailable' | 'timeout',
    { message, words }: { message: string; words: Words },
    connected: boolean
) =>
    new ConnectorError(code, message, {
        retryable: true,
        sentToProvider: connected ? 'unknown' : 'no',
        words
    })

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
        async resolve(hostname, signal) {
            // The total timeout covers DNS too: a lookup that outlives it ends the request here.
            let onAbort: () => void = () => {}
            const aborted = new Promise<never>((_, reject) => {
                onAbort = () => reject(abortError(signal, hostname, 'no'))
                signal.addEventListener('abort', onAbort, { once: true })
            })

            try {
                if (signal.aborted) {
                    throw abortError(signal, hostname, 'no')
                }

                const lookedUp = options.resolve
                    ? options.resolve(hostname)
                    : lookup(hostname, { all: true, verbatim: true }).then((all) =>
                          all.map((entry) => entry.address)
                      )

                return await Promise.race([lookedUp, aborted])
            } catch (error) {
                if (error instanceof ConnectorError) {
                    throw error
                }

                const { message, hint, words } = said('egress.unresolved', {
                    params: { host: hostname },
                    message: `Could not resolve ${hostname}.`,
                    hint: 'Check the host name, and that Grant’s DNS can resolve it.'
                })

                throw new ConnectorError('unavailable', message, {
                    retryable: true,
                    sentToProvider: 'no',
                    hint,
                    words
                })
            } finally {
                signal.removeEventListener('abort', onAbort)
                aborted.catch(() => undefined)
            }
        },

        send(request: TransportRequest): Promise<TransportResponse> {
            const { url, addresses } = request
            const host = normalizeHost(url.hostname)

            if (addresses.length === 0) {
                return Promise.reject(new Error('The Node transport connects only to checked addresses.'))
            }

            if (request.signal.aborted) {
                return Promise.reject(abortError(request.signal, host, 'no'))
            }

            const pinned = addresses.map((address) => ({
                address: formatAddress(address),
                family: address.family
            }))
            const https = url.protocol === 'https:'
            // Every connection lookup answers with the checked addresses, whatever it is asked. With `all`,
            // Node tries each in turn (Happy Eyeballs, on by default since Node 20), so a host whose IPv6 is unreachable still connects
            // over IPv4; it never reaches an address that was not checked.
            const pin: LookupFunction = (_hostname, lookupOptions, callback) => {
                const [first] = pinned as [(typeof pinned)[number]]

                if (lookupOptions.all) {
                    ;(callback as (error: null, all: { address: string; family: number }[]) => void)(
                        null,
                        pinned
                    )
                } else {
                    callback(null, first.address, first.family)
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
                    ...(https && {
                        // SNI carries names only (RFC 6066); an IP literal host sends none.
                        ...(parseAddress(host) === undefined && { servername: host }),
                        ...(options.ca && { ca: options.ca })
                    })
                })
                const connectTimer = setTimeout(() => {
                    const message = `Could not connect to ${host} in time.`
                    fail(
                        failure(
                            'timeout',
                            said('egress.connect_timeout', { params: { host }, message }),
                            false
                        )
                    )
                }, connectTimeoutMs)
                let headersTimer: ReturnType<typeof setTimeout> | undefined
                const onAbort = () => fail(abortError(request.signal, host, connected ? 'unknown' : 'no'))

                request.signal.addEventListener('abort', onAbort, { once: true })

                outgoing.on('socket', (socket) => {
                    socket.once(https ? 'secureConnect' : 'connect', () => {
                        connected = true
                        clearTimeout(connectTimer)
                        headersTimer = setTimeout(() => {
                            const message = `${host} did not send a response in time.`
                            const named = said('egress.no_response', { params: { host }, message })

                            fail(failure('timeout', named, true))
                        }, headersTimeoutMs)
                    })
                })

                outgoing.on('response', (incoming) => {
                    clearTimeout(connectTimer)
                    clearTimeout(headersTimer)
                    request.signal.removeEventListener('abort', onAbort)

                    if (request.signal.aborted) {
                        incoming.destroy()
                        fail(abortError(request.signal, host, 'yes'))
                        return
                    }

                    settled = true
                    // The total timeout and the caller's cancel still apply while the body is read.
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
                    const { code } = error
                    const message = `Could not reach ${host}${code ? ` (${code})` : ''}.`
                    const named = code
                        ? said('egress.unreachable_code', { params: { host, code }, message })
                        : said('egress.unreachable', { params: { host }, message })

                    fail(failure('unavailable', named, connected))
                })

                outgoing.end(request.body)
            })
        }
    }
}
