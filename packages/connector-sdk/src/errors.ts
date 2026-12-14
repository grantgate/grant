// SPDX-License-Identifier: Apache-2.0
// Error taxonomy shared by every connector (.plan/11 §11). `sentToProvider` decides whether a failed
// dispatch may be retried (D-11.13, 09 §8.4).

export type ConnectorErrorCode =
    | 'auth_failed'
    | 'permission_denied'
    | 'not_found'
    | 'invalid_request'
    | 'conflict'
    | 'rate_limited'
    | 'unavailable'
    | 'timeout'
    | 'response_too_large'
    | 'egress_blocked'
    /** The caller cancelled the request (its AbortSignal): not retryable, it was asked to stop. */
    | 'cancelled'
    | 'unknown'

export interface ConnectorErrorOptions {
    retryable: boolean
    /** `no`: the provider never saw the request; `unknown`: it may have acted on it. */
    sentToProvider: 'no' | 'yes' | 'unknown'
    retryAfterMs?: number
    providerStatus?: number
    /** Trimmed to 500 characters. */
    providerMessage?: string
    hint?: string
}

const MAX_PROVIDER_MESSAGE = 500

export class ConnectorError extends Error {
    readonly code: ConnectorErrorCode
    readonly options: ConnectorErrorOptions

    /** `message` is shown to users: say what is wrong and how to fix it, and never include a secret. */
    constructor(code: ConnectorErrorCode, message: string, options: ConnectorErrorOptions) {
        super(message)
        this.name = 'ConnectorError'
        this.code = code
        this.options = {
            ...options,
            ...(options.providerMessage !== undefined && {
                providerMessage: options.providerMessage.slice(0, MAX_PROVIDER_MESSAGE)
            })
        }
    }

    /**
     * Maps a provider's error response to a code. Connectors call it for any status they do not handle
     * themselves, and may pass a message and hint that fit the provider better.
     */
    static async fromResponse(
        response: Response,
        operation: string,
        override: { message?: string; hint?: string; now?: Date; rateLimitOnRetryAfter?: boolean } = {}
    ): Promise<ConnectorError> {
        const providerMessage = await readProviderMessage(response)
        const { status } = response
        // Pass ctx.clock.now(): an HTTP-date Retry-After is measured against it.
        const retryAfter = response.headers.get('retry-after')
        const retryAfterMs = parseRetryAfter(retryAfter, override.now)
        const rateLimited =
            retryAfterMs !== undefined ||
            (override.rateLimitOnRetryAfter === true && retryAfter !== null) ||
            /rate limit/i.test(providerMessage)
        const code = codeForStatus(status, rateLimited)
        const retryable = code === 'rate_limited' || code === 'unavailable' || code === 'unknown'
        const message =
            (code === 'rate_limited' && override.rateLimitOnRetryAfter ? undefined : override.message) ??
            `${operation} failed: the provider answered HTTP ${status}${providerMessage ? ` (${providerMessage.slice(0, 200)})` : ''}.`

        const hint =
            code === 'rate_limited' && override.rateLimitOnRetryAfter
                ? 'Wait for the provider rate limit before trying again.'
                : override.hint
        return new ConnectorError(code, message, {
            retryable,
            // A 5xx may come from a proxy after the provider acted, so a dispatch cannot tell.
            sentToProvider: status >= 500 ? 'unknown' : 'yes',
            providerStatus: status,
            ...(providerMessage && { providerMessage }),
            ...(retryAfterMs !== undefined && { retryAfterMs }),
            ...(hint !== undefined && { hint })
        })
    }
}

export const isConnectorError = (error: unknown): error is ConnectorError => error instanceof ConnectorError

function codeForStatus(status: number, rateLimited: boolean): ConnectorErrorCode {
    if (status === 429 || (status === 403 && rateLimited)) {
        return 'rate_limited'
    }

    if (status >= 500) {
        return 'unavailable'
    }

    switch (status) {
        case 401:
            return 'auth_failed'
        case 403:
            return 'permission_denied'
        case 404:
        case 410:
            return 'not_found'
        case 409:
            return 'conflict'
        case 413:
            return 'response_too_large'
        default:
            return status >= 400 ? 'invalid_request' : 'unknown'
    }
}

/** The provider's own explanation: `message` of a JSON body, otherwise the start of the text. */
async function readProviderMessage(response: Response): Promise<string> {
    let text: string

    try {
        text = await response.text()
    } catch {
        return ''
    }

    try {
        const body = JSON.parse(text) as { message?: unknown; error?: unknown }
        // Google APIs wrap it: `{ error: { code, message, status } }`.
        const nested =
            body.error && typeof body.error === 'object'
                ? (body.error as { message?: unknown }).message
                : undefined
        // The first that is text: a top-level `message` object must not hide Google's own message.
        const message = [body.message, nested, body.error].find((value) => typeof value === 'string')

        if (typeof message === 'string') {
            return message.slice(0, MAX_PROVIDER_MESSAGE)
        }
    } catch {
        // Not JSON: fall through to the raw text.
    }

    return text.trim().slice(0, MAX_PROVIDER_MESSAGE)
}

// RFC 9110 HTTP-date: IMF-fixdate and the two obsolete formats recipients must accept.
const HTTP_DATES = [
    /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/i,
    /^[A-Z][a-z]+, \d{2}-[A-Z][a-z]{2}-\d{2} \d{2}:\d{2}:\d{2} GMT$/i,
    /^[A-Z][a-z]{2} [A-Z][a-z]{2} (?: \d|\d{2}) \d{2}:\d{2}:\d{2} \d{4}$/i
]

/** `Retry-After` in seconds or as an HTTP date, in milliseconds from `now`. */
export function parseRetryAfter(value: string | null, now: Date = new Date()): number | undefined {
    const text = value?.trim()
    if (!text) return undefined
    if (/^\d+$/.test(text)) return Number(text) * 1000
    if (!HTTP_DATES.some((pattern) => pattern.test(text))) return undefined

    // asctime has no zone suffix, but HTTP dates are UTC.
    const at = Date.parse(/ GMT$/i.test(text) ? text : `${text} GMT`)

    return Number.isNaN(at) ? undefined : Math.max(0, at - now.getTime())
}
