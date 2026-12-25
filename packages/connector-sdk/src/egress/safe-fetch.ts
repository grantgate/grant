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
    /**
     * Every address the host resolved to, all checked, in resolver order. The transport may try each
     * (Happy Eyeballs) but nothing else. Empty where the platform resolves (Workers, 13 §7.4).
     */
    addresses: readonly Address[]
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
    /** No caller may raise the cap beyond this. */
    maxResponseCeiling: 8 * 1024 * 1024,
    maxRedirects: 3
} as const

/** Removed when a redirect leaves the origin (13 §7.1 step 9), along with the caller's own. */
const CREDENTIAL_HEADERS = ['authorization', 'cookie', 'proxy-authorization']

const REDIRECTS = new Set([301, 302, 303, 307, 308])
const NULL_BODY = new Set([204, 205, 304])

export interface SafeFetchOptions {
    transport: Transport
    policy: EgressPolicy
    /** Sent as User-Agent: `Grant/<version>`. */
    version: string
    log?: Logger
    now?: () => number
}

/** The body as bytes, and the Content-Type fetch would give it when the caller sets none. */
function bodyBytes(body: BodyInit | null | undefined): { bytes?: Uint8Array; contentType?: string } {
    if (body === null || body === undefined) {
        return {}
    }

    if (typeof body === 'string') {
        return { bytes: new TextEncoder().encode(body), contentType: 'text/plain;charset=UTF-8' }
    }

    if (body instanceof URLSearchParams) {
        return {
            bytes: new TextEncoder().encode(body.toString()),
            contentType: 'application/x-www-form-urlencoded;charset=UTF-8'
        }
    }

    if (body instanceof Uint8Array) {
        return { bytes: body }
    }

    if (body instanceof ArrayBuffer) {
        return { bytes: new Uint8Array(body) }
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
        ? error.amended({ sentToProvider: 'yes' })
        : error
}

/** What Node refuses in a header's value; `Headers` itself refuses only NUL, CR and LF of these. */
const NOT_IN_A_HEADER = /[^\t\x20-\x7e\x80-\xff]/

/** The caller's headers. One that HTTP does not allow is refused here, without quoting its value. */
function headersOf(init: SafeRequestInit): Headers {
    let headers: Headers | undefined

    try {
        headers = new Headers(init.headers)
    } catch {
        // Not kept as a cause: the platform's message quotes the whole value, which can be a token.
    }

    if (!headers || [...headers].some(([, value]) => NOT_IN_A_HEADER.test(value))) {
        throw new ConnectorError(
            'invalid_request',
            'The request cannot be sent: a header has a name or a value that HTTP does not allow.',
            {
                retryable: false,
                sentToProvider: 'no',
                hint: 'Check that the connection’s secrets have no line breaks or other control characters.'
            }
        )
    }

    return headers
}

/** A whole number at or above `min`; undefined means the default. Anything else is a caller bug. */
function limit(value: number | undefined, name: string, fallback: number, min: number): number {
    if (value === undefined) {
        return fallback
    }

    if (Number.isNaN(value) || value < min || (Number.isFinite(value) && !Number.isInteger(value))) {
        throw new ConnectorError(
            'invalid_request',
            `SafeFetch ${name} must be a whole number of at least ${min}.`,
            {
                retryable: false,
                sentToProvider: 'no'
            }
        )
    }

    return value
}

/** Why the request's signal fired: SafeFetch's own deadline, or the caller cancelling. */
export function abortError(
    signal: AbortSignal,
    host: string,
    sentToProvider: 'no' | 'yes' | 'unknown'
): ConnectorError {
    const reason = signal.reason as { name?: string } | undefined

    return reason?.name === 'TimeoutError'
        ? new ConnectorError('timeout', `${host || 'The provider'} did not answer in time.`, {
              retryable: true,
              sentToProvider
          })
        : new ConnectorError('cancelled', `The request to ${host || 'the provider'} was cancelled.`, {
              retryable: false,
              sentToProvider
          })
}

async function readCapped(
    response: TransportResponse,
    cap: number,
    host: string,
    signal: AbortSignal,
    bodiless: boolean
): Promise<Uint8Array> {
    const tooLarge = () =>
        new ConnectorError('response_too_large', `${host} sent more than ${Math.floor(cap / 1024)} KB.`, {
            retryable: false,
            sentToProvider: 'yes'
        })
    const declared = Number(response.headers.get('content-length') ?? Number.NaN)

    // HEAD and 304 state the length of a body they never send.
    if (!bodiless && declared > cap) {
        response.cancel()
        throw tooLarge()
    }

    const chunks: Uint8Array[] = []
    let size = 0

    try {
        for await (const chunk of response.body ?? []) {
            size += chunk.length

            if (size > cap) {
                response.cancel()
                throw tooLarge()
            }

            chunks.push(chunk)
        }
    } catch (error) {
        if (error instanceof ConnectorError) {
            throw error
        }

        // The server answered, then the body stopped: a timeout or cancel, or a broken connection.
        throw signal.aborted
            ? abortError(signal, host, 'yes')
            : new ConnectorError('unavailable', `The connection to ${host} broke while reading its answer.`, {
                  retryable: true,
                  sentToProvider: 'yes'
              })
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
        let method = (init.method ?? 'GET').toUpperCase()
        let host = ''
        let status = 0

        // A request whose caller already gave up is never sent.
        if (init.signal?.aborted) {
            throw abortError(init.signal, '', 'no')
        }

        // A limit that is not a number would switch the limit off: refuse it instead.
        const timeoutMs = Math.min(
            limit(init.timeoutMs, 'timeoutMs', SAFE_FETCH_DEFAULTS.timeoutMs, 1),
            SAFE_FETCH_DEFAULTS.maxTimeoutMs
        )
        const cap = Math.min(
            limit(init.maxResponseBytes, 'maxResponseBytes', SAFE_FETCH_DEFAULTS.maxResponseBytes, 1),
            SAFE_FETCH_DEFAULTS.maxResponseCeiling
        )
        const maxRedirects = Math.min(
            limit(init.followRedirects, 'followRedirects', SAFE_FETCH_DEFAULTS.maxRedirects, 0),
            SAFE_FETCH_DEFAULTS.maxRedirects
        )
        // `redirect: 'manual'` or followRedirects 0 hands a 3xx back to the caller (to read Location).
        const manual = init.redirect === 'manual' || maxRedirects === 0
        const credentials = [
            ...CREDENTIAL_HEADERS,
            ...(init.credentialHeaders ?? []).map((h) => h.toLowerCase())
        ]
        const controller = new AbortController()
        const timer = setTimeout(
            () => controller.abort(new DOMException('SafeFetch timed out', 'TimeoutError')),
            timeoutMs
        )
        // Keep the caller's reason: its own deadline (AbortSignal.timeout) stays a timeout.
        const onCallerAbort = () => controller.abort(init.signal?.reason)

        init.signal?.addEventListener('abort', onCallerAbort, { once: true })

        try {
            const headers = headersOf(init)
            const prepared = bodyBytes(init.body)
            let body = prepared.bytes
            let current: string | URL = input

            headers.set('user-agent', `Grant/${options.version}`)
            // The transport sets these from the checked URL and the body.
            headers.delete('host')
            headers.delete('content-length')

            if (prepared.contentType && !headers.has('content-type')) {
                headers.set('content-type', prepared.contentType)
            }

            for (let hop = 0; ; hop++) {
                try {
                    const checked = checkUrl(current, policy, { resolves: transport.resolve !== undefined })
                    let addresses = checked.literal ? [checked.literal] : []

                    host = checked.host

                    if (addresses.length === 0 && transport.resolve) {
                        // Once per hop; the connection goes only to these checked addresses: no rebinding.
                        addresses = checkResolved(
                            await transport.resolve(checked.host, controller.signal),
                            checked,
                            policy
                        )
                    }

                    if (controller.signal.aborted) {
                        throw abortError(controller.signal, host, 'no')
                    }

                    const response = await transport.send({
                        url: checked.url,
                        method,
                        headers,
                        ...(body && { body }),
                        addresses,
                        signal: controller.signal
                    })

                    status = response.status

                    if (status < 200 || status > 599) {
                        response.cancel()
                        throw new ConnectorError(
                            'invalid_request',
                            `${checked.host} answered with HTTP ${status}, which is not a valid response.`,
                            { retryable: false, sentToProvider: 'yes', providerStatus: status }
                        )
                    }

                    if (REDIRECTS.has(status) && init.redirect === 'error' && !manual) {
                        response.cancel()
                        throw new ConnectorError(
                            'invalid_request',
                            `${checked.host} redirected, which this request does not allow.`,
                            {
                                retryable: false,
                                sentToProvider: 'yes',
                                providerStatus: status
                            }
                        )
                    }

                    const location = response.headers.get('location')

                    if (REDIRECTS.has(status) && location !== null && !manual) {
                        response.cancel()
                        const redirected = (message: string, code: 'invalid_request' | 'egress_blocked') =>
                            new ConnectorError(code, message, {
                                retryable: false,
                                sentToProvider: 'yes',
                                providerStatus: status
                            })

                        if (hop >= maxRedirects) {
                            throw redirected(
                                `${checked.host} redirected more than ${maxRedirects} times.`,
                                'invalid_request'
                            )
                        }

                        let next: URL

                        try {
                            next = new URL(location, checked.url)
                        } catch {
                            throw redirected(`${checked.host} sent an invalid redirect.`, 'invalid_request')
                        }

                        if (checked.url.protocol === 'https:' && next.protocol === 'http:') {
                            throw redirected(
                                `${checked.host} redirected from https to http, which Grant does not follow.`,
                                'egress_blocked'
                            )
                        }

                        if (next.origin !== checked.url.origin) {
                            for (const name of credentials) {
                                headers.delete(name)
                            }
                        }

                        if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
                            method = method === 'HEAD' ? 'HEAD' : 'GET'
                            body = undefined
                            headers.delete('content-type')
                        }

                        current = next
                        continue
                    }

                    const bytes = await readCapped(
                        response,
                        cap,
                        checked.host,
                        controller.signal,
                        method === 'HEAD' || NULL_BODY.has(status)
                    )

                    return new Response(NULL_BODY.has(status) ? null : (bytes as Uint8Array<ArrayBuffer>), {
                        status,
                        statusText: response.statusText,
                        headers: response.headers
                    })
                } catch (error) {
                    throw hop > 0 ? afterSending(error) : error
                }
            }
        } catch (error) {
            if (error instanceof ConnectorError) {
                throw error
            }

            // Nothing should get here; if it does, it still says what happened and whether it was sent.
            throw controller.signal.aborted
                ? abortError(controller.signal, host, status > 0 ? 'yes' : 'unknown')
                : new ConnectorError(
                      'unknown',
                      `The request to ${host || 'the provider'} failed unexpectedly.`,
                      {
                          retryable: false,
                          sentToProvider: status > 0 ? 'yes' : 'unknown',
                          hint: 'Check at the provider whether anything already happened before you try again; if it keeps happening, check the address in the connection’s settings and any proxy between Grant and the provider.',
                          hintLooksFirst: true
                      },
                      error
                  )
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
