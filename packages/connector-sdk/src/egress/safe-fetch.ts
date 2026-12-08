// SPDX-License-Identifier: Apache-2.0
// SafeFetch (.plan/13 §7, 11 §6): the only way connectors reach the network. Every hop is checked, the
// address is resolved once and the connection pinned to it (on Node), redirects are followed by hand,
// and responses are capped in time and size. The transport is the only part that differs per edition.

import { ConnectorError } from '../errors.ts'
import type { Logger, SafeFetch, SafeRequestInit } from '../types.ts'
import type { Address } from './ip.ts'
import { checkResolved, checkUrl, type EgressPolicy } from './policy.ts'

export interface TransportRequest {
    url: URL
    method: string
    headers: Headers
    body?: Uint8Array
    /** The checked address to connect to. Undefined where the platform resolves (Workers, 13 §7.4). */
    address?: Address
    signal: AbortSignal
}

export interface TransportResponse {
    status: number
    statusText: string
    headers: Headers
    body: AsyncIterable<Uint8Array> | null
    /** Stops reading and frees the connection. */
    cancel(): void
}

/**
 * Connects and sends one request, never following redirects. Errors are ConnectorErrors that say whether
 * the request reached the server: `sentToProvider: 'no'` before the connection was up, `'unknown'` after.
 */
export interface Transport {
    /** A and AAAA, once per hop. Absent where the platform cannot resolve or pin (Workers). */
    resolve?(hostname: string, signal: AbortSignal): Promise<string[]>
    send(request: TransportRequest): Promise<TransportResponse>
}

export const SAFE_FETCH_DEFAULTS = {
    timeoutMs: 15_000,
    maxTimeoutMs: 30_000,
    maxResponseBytes: 1024 * 1024,
    maxRedirects: 3
} as const

/** Removed when a redirect leaves the origin (13 §7.1 step 9), along with the caller's own. */
const CREDENTIAL_HEADERS = ['authorization', 'cookie', 'proxy-authorization']

const REDIRECTS = new Set([301, 302, 303, 307, 308])
const NULL_BODY = new Set([101, 103, 204, 205, 304])

export interface SafeFetchOptions {
    transport: Transport
    policy: EgressPolicy
    /** Sent as User-Agent: `Grant/<version>`. */
    version: string
    log?: Logger
    now?: () => number
}

async function bodyBytes(body: BodyInit | null | undefined): Promise<Uint8Array | undefined> {
    if (body === null || body === undefined) {
        return undefined
    }

    if (typeof body === 'string' || body instanceof URLSearchParams) {
        return new TextEncoder().encode(String(body))
    }

    if (body instanceof Uint8Array) {
        return body
    }

    if (body instanceof ArrayBuffer) {
        return new Uint8Array(body)
    }

    throw new ConnectorError(
        'invalid_request',
        'SafeFetch sends string, URLSearchParams or byte bodies only.',
        {
            retryable: false,
            sentToProvider: 'no'
        }
    )
}

/** The request left on an earlier hop, so a failure now cannot mean "never sent". */
function afterSending(error: unknown): unknown {
    return error instanceof ConnectorError && error.options.sentToProvider === 'no'
        ? new ConnectorError(error.code, error.message, { ...error.options, sentToProvider: 'yes' })
        : error
}

async function readCapped(response: TransportResponse, cap: number, host: string): Promise<Uint8Array> {
    const tooLarge = () =>
        new ConnectorError('response_too_large', `${host} sent more than ${Math.floor(cap / 1024)} KB.`, {
            retryable: false,
            sentToProvider: 'yes'
        })
    const declared = Number(response.headers.get('content-length') ?? Number.NaN)

    if (declared > cap) {
        response.cancel()
        throw tooLarge()
    }

    const chunks: Uint8Array[] = []
    let size = 0

    for await (const chunk of response.body ?? []) {
        size += chunk.length

        if (size > cap) {
            response.cancel()
            throw tooLarge()
        }

        chunks.push(chunk)
    }

    const out = new Uint8Array(size)
    let at = 0

    for (const chunk of chunks) {
        out.set(chunk, at)
        at += chunk.length
    }

    return out
}

export function createSafeFetch(options: SafeFetchOptions): SafeFetch {
    const { transport, policy, log } = options
    const now = options.now ?? (() => Date.now())

    return async (input: string | URL, init: SafeRequestInit = {}) => {
        const started = now()
        const timeoutMs = Math.min(
            init.timeoutMs ?? SAFE_FETCH_DEFAULTS.timeoutMs,
            SAFE_FETCH_DEFAULTS.maxTimeoutMs
        )
        const cap = init.maxResponseBytes ?? SAFE_FETCH_DEFAULTS.maxResponseBytes
        const maxRedirects = Math.min(init.followRedirects ?? SAFE_FETCH_DEFAULTS.maxRedirects, 3)
        const credentials = [
            ...CREDENTIAL_HEADERS,
            ...(init.credentialHeaders ?? []).map((h) => h.toLowerCase())
        ]
        const controller = new AbortController()
        const timer = setTimeout(
            () => controller.abort(new DOMException('SafeFetch timed out', 'TimeoutError')),
            timeoutMs
        )
        const onCallerAbort = () => controller.abort(init.signal?.reason)

        init.signal?.addEventListener('abort', onCallerAbort, { once: true })

        let method = (init.method ?? 'GET').toUpperCase()
        const headers = new Headers(init.headers)
        let body = await bodyBytes(init.body)
        let current: string | URL = input
        let host = ''
        let status = 0

        headers.set('user-agent', `Grant/${options.version}`)
        // The transport sets these from the checked URL and the body.
        headers.delete('host')
        headers.delete('content-length')

        try {
            for (let hop = 0; ; hop++) {
                try {
                    const checked = checkUrl(current, policy)
                    let address = checked.literal

                    host = checked.host

                    if (!address && transport.resolve) {
                        // Once per hop, and the connection goes to exactly this address: no rebinding.
                        const resolved = await transport.resolve(checked.host, controller.signal)

                        address = checkResolved(resolved, checked, policy)[0]
                    }

                    const response = await transport.send({
                        url: checked.url,
                        method,
                        headers,
                        ...(body && { body }),
                        ...(address && { address }),
                        signal: controller.signal
                    })

                    status = response.status
                    const location = response.headers.get('location')

                    if (REDIRECTS.has(response.status) && location !== null) {
                        response.cancel()

                        if (hop >= maxRedirects) {
                            throw new ConnectorError(
                                'invalid_request',
                                `${checked.host} redirected more than ${maxRedirects} times.`,
                                { retryable: false, sentToProvider: 'yes', providerStatus: response.status }
                            )
                        }

                        const next = new URL(location, checked.url)

                        if (checked.url.protocol === 'https:' && next.protocol === 'http:') {
                            throw new ConnectorError(
                                'egress_blocked',
                                `${checked.host} redirected from https to http, which Grant does not follow.`,
                                { retryable: false, sentToProvider: 'yes', providerStatus: response.status }
                            )
                        }

                        if (next.origin !== checked.url.origin) {
                            for (const name of credentials) {
                                headers.delete(name)
                            }
                        }

                        if (
                            response.status === 303 ||
                            ((response.status === 301 || response.status === 302) && method === 'POST')
                        ) {
                            method = method === 'HEAD' ? 'HEAD' : 'GET'
                            body = undefined
                            headers.delete('content-type')
                            headers.delete('content-length')
                        }

                        current = next
                        continue
                    }

                    const bytes = await readCapped(response, cap, checked.host)

                    return new Response(
                        NULL_BODY.has(response.status) ? null : (bytes as Uint8Array<ArrayBuffer>),
                        {
                            status: response.status,
                            statusText: response.statusText,
                            headers: response.headers
                        }
                    )
                } catch (error) {
                    throw hop > 0 ? afterSending(error) : error
                }
            }
        } catch (error) {
            if (controller.signal.aborted && !(error instanceof ConnectorError)) {
                // Aborted while reading the body: the server had answered.
                throw new ConnectorError('timeout', `${host || 'The provider'} did not answer in time.`, {
                    retryable: true,
                    sentToProvider: status > 0 ? 'yes' : 'unknown'
                })
            }

            throw error
        } finally {
            clearTimeout(timer)
            init.signal?.removeEventListener('abort', onCallerAbort)
            // Never the query string, headers or body (13 §7.1 step 10).
            log?.info('egress', {
                method,
                host,
                status,
                durationMs: now() - started,
                ...(init.operation && { operation: init.operation })
            })
        }
    }
}
