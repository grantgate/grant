// SPDX-License-Identifier: Apache-2.0
// SafeFetch (.plan/13 §7, 11 §6): the only way connectors reach the network. Every hop is checked, the
// address is resolved once and the connection pinned to it (on Node), redirects are followed by hand,
// and responses are capped in time and size. The transport is the only part that differs per edition.

import { joined, said, type Words } from '@grantgate/words'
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

    const { message, words } = said('egress.body_type', {
        message: 'SafeFetch sends string, URLSearchParams or byte bodies only.'
    })

    throw new ConnectorError('invalid_request', message, { retryable: false, sentToProvider: 'no', words })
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
        const { message, hint, words } = said('egress.header', {
            message: 'The request cannot be sent: a header has a name or a value that HTTP does not allow.',
            hint: 'Check that the connection’s secrets have no line breaks or other control characters.'
        })

        throw new ConnectorError('invalid_request', message, {
            retryable: false,
            sentToProvider: 'no',
            hint,
            words
        })
    }

    return headers
}

/** A whole number at or above `min`; undefined means the default. Anything else is a caller bug. */
function limit(value: number | undefined, name: string, fallback: number, min: number): number {
    if (value === undefined) {
        return fallback
    }

    if (Number.isNaN(value) || value < min || (Number.isFinite(value) && !Number.isInteger(value))) {
        const { message, words } = said('egress.limit', {
            params: { name, min },
            message: `SafeFetch ${name} must be a whole number of at least ${min}.`
        })

        throw new ConnectorError('invalid_request', message, {
            retryable: false,
            sentToProvider: 'no',
            words
        })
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

    if (reason?.name === 'TimeoutError') {
        const message = `${host || 'The provider'} did not answer in time.`
        const { words } = host
            ? said('egress.no_answer', { params: { host }, message })
            : said('egress.no_answer_provider', { message })

        return new ConnectorError('timeout', message, { retryable: true, sentToProvider, words })
    }

    const message = `The request to ${host || 'the provider'} was cancelled.`
    const { words } = host
        ? said('egress.cancelled', { params: { host }, message })
        : said('egress.cancelled_provider', { message })

    return new ConnectorError('cancelled', message, { retryable: false, sentToProvider, words })
}

async function readCapped(
    response: TransportResponse,
    cap: number,
    host: string,
    signal: AbortSignal,
    bodiless: boolean
): Promise<Uint8Array> {
    const tooLarge = () => {
        const kb = Math.floor(cap / 1024)
        const { message, words } = said('egress.too_large', {
            params: { host, kb },
            message: `${host} sent more than ${kb} KB.`
        })

        return new ConnectorError('response_too_large', message, {
            retryable: false,
            sentToProvider: 'yes',
            words
        })
    }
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
        if (signal.aborted) throw abortError(signal, host, 'yes')

        const { message, words } = said('egress.broke', {
            params: { host },
            message: `The connection to ${host} broke while reading its answer.`
        })

        throw new ConnectorError('unavailable', message, { retryable: true, sentToProvider: 'yes', words })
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
                        const { message, words } = said('egress.bad_status', {
                            params: { host: checked.host, status },
                            message: `${checked.host} answered with HTTP ${status}, which is not a valid response.`
                        })

                        throw new ConnectorError('invalid_request', message, {
                            retryable: false,
                            sentToProvider: 'yes',
                            providerStatus: status,
                            words
                        })
                    }

                    if (REDIRECTS.has(status) && init.redirect === 'error' && !manual) {
                        response.cancel()
                        const { message, words } = said('egress.redirect_refused', {
                            params: { host: checked.host },
                            message: `${checked.host} redirected, which this request does not allow.`
                        })

                        throw new ConnectorError('invalid_request', message, {
                            retryable: false,
                            sentToProvider: 'yes',
                            providerStatus: status,
                            words
                        })
                    }

                    const location = response.headers.get('location')

                    if (REDIRECTS.has(status) && location !== null && !manual) {
                        response.cancel()
                        const redirected = (
                            { message, words }: { message: string; words: Words },
                            code: 'invalid_request' | 'egress_blocked' = 'invalid_request'
                        ) =>
                            new ConnectorError(code, message, {
                                retryable: false,
                                sentToProvider: 'yes',
                                providerStatus: status,
                                words
                            })
                        const params = { host: checked.host }

                        if (hop >= maxRedirects) {
                            const message = `${checked.host} redirected more than ${maxRedirects} times.`
                            const both = { ...params, max: maxRedirects }

                            throw redirected(said('egress.too_many_redirects', { params: both, message }))
                        }

                        let next: URL

                        try {
                            next = new URL(location, checked.url)
                        } catch {
                            const message = `${checked.host} sent an invalid redirect.`

                            throw redirected(said('egress.invalid_redirect', { params, message }))
                        }

                        if (checked.url.protocol === 'https:' && next.protocol === 'http:') {
                            const message = `${checked.host} redirected from https to http, which Grant does not follow.`

                            throw redirected(said('egress.downgrade', { params, message }), 'egress_blocked')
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
            if (controller.signal.aborted) {
                throw abortError(controller.signal, host, status > 0 ? 'yes' : 'unknown')
            }

            const message = `The request to ${host || 'the provider'} failed unexpectedly.`
            const failed = host
                ? said('egress.unexpected', { params: { host }, message })
                : said('egress.unexpected_provider', { message })
            const advice = said('egress.check_before_again', {
                hint: 'Check at the provider whether anything already happened before you try again; if it keeps happening, check the address in the connection’s settings and any proxy between Grant and the provider.'
            })
            const { words } = joined([{ message, words: failed.words }], [advice])

            throw new ConnectorError(
                'unknown',
                message,
                {
                    retryable: false,
                    sentToProvider: status > 0 ? 'yes' : 'unknown',
                    hint: advice.hint,
                    hintLooksFirst: true,
                    ...(words && { words })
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
