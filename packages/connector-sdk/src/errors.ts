// SPDX-License-Identifier: Apache-2.0
// Error taxonomy shared by every connector (.plan/11 §11). `sentToProvider` decides whether a failed
// dispatch may be retried (D-11.13, 09 §8.4).

import { type Joined, joined, said, type Words } from '@grantgate/words'
import type { Logger } from './types.ts'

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
    /**
     * Of a `rate_limited` error: the limit is that of one account at the provider alone, so what belongs to
     * others can still be asked for. Without it, the wait counts for the whole connection. Never shown.
     */
    rateLimitScope?: 'account'
    providerStatus?: number
    /** Trimmed to 500 characters. */
    providerMessage?: string
    hint?: string
    /**
     * Of `hint`: it says to look at the provider before anything is run again. Grant then adds no advice of its
     * own to it. It belongs to that hint, so `amended` drops it with a hint that replaces it.
     */
    hintLooksFirst?: boolean
    /**
     * Names what Grant wrote of `message` and `hint`, so that a page can say it in another language. Copying
     * `options` copies it too, past what it names: say something anew with `amended`, which does not.
     */
    words?: Words | Joined
}

/** A `providerMessage` this long may have been cut. */
export const MAX_PROVIDER_MESSAGE = 500

export class ConnectorError extends Error {
    readonly code: ConnectorErrorCode
    readonly options: ConnectorErrorOptions

    /**
     * `message` is logged, stored and shown to users: say what is wrong and how to fix it, in Grant's own
     * words. Never include a secret, nor the text of another error or of a provider's answer; give what was
     * thrown as `cause`, for its class and code.
     */
    constructor(code: ConnectorErrorCode, message: string, options: ConnectorErrorOptions, cause?: unknown) {
        super(message, { cause })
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
     * The same failure said or judged anew, by whoever knows more of it: its code and cause stay. `words` of
     * `changes` names what is said anew; what stays keeps its name.
     */
    amended(changes: Partial<ConnectorErrorOptions>, message = this.message): ConnectorError {
        const { hintLooksFirst, ...rest } = this.options
        // Also `hint: undefined`, which takes the hint away.
        const kept = 'hint' in changes ? rest : this.options
        const options = { ...kept, ...changes }
        const [renamed, rehinted] = [message !== this.message, 'hint' in changes]

        if (renamed || rehinted) {
            const named = (anew: boolean) => (anew ? changes.words : this.options.words)
            const { words } = joined(
                [{ message, words: named(renamed) }],
                options.hint === undefined ? [] : [{ hint: options.hint, words: named(rehinted) }]
            )
            delete options.words
            if (words) options.words = words
        }

        return new ConnectorError(this.code, message, options, this.cause)
    }

    /**
     * Maps a provider's error response to a code. Connectors call it for any status they do not handle
     * themselves, and may pass a message and hint that fit the provider better.
     */
    static async fromResponse(
        response: Response,
        operation: string,
        override: {
            message?: string
            hint?: string
            now?: Date
            rateLimitOnRetryAfter?: boolean
            /** Names `message` and `hint` of this override. */
            words?: Words | Joined
            /** Names what is said where no `message` is given: that `operation` failed, with the status. */
            failed?: Words
        } = {}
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
        const waits = code === 'rate_limited' && override.rateLimitOnRetryAfter
        const given = waits ? undefined : override.message
        const message = given ?? `${operation} failed: the provider answered HTTP ${status}.`
        const advice = waits
            ? said('provider.wait_rate_limit', {
                  hint: 'Wait for the provider rate limit before trying again.'
              })
            : override.hint === undefined
              ? DEFAULT_HINTS[code]
              : { hint: override.hint, words: override.words }
        const { words } = joined(
            [{ message, words: given === undefined ? override.failed : override.words }],
            advice ? [advice] : []
        )
        const hintLooksFirst = !waits && override.hint === undefined && HINTS_THAT_LOOK_FIRST.has(code)
        return new ConnectorError(code, message, {
            retryable,
            // A 5xx may come from a proxy after the provider acted, so a dispatch cannot tell.
            sentToProvider: status >= 500 ? 'unknown' : 'yes',
            providerStatus: status,
            ...(providerMessage && { providerMessage }),
            ...(retryAfterMs !== undefined && { retryAfterMs }),
            ...(advice && { hint: advice.hint }),
            ...(hintLooksFirst && { hintLooksFirst }),
            ...(words && { words })
        })
    }
}

export const isConnectorError = (error: unknown): error is ConnectorError => error instanceof ConnectorError

/**
 * What to do about a provider's refusal, where the caller knows no better. Where the provider may have acted,
 * the advice starts with looking there, so that it cannot be read as "do it again".
 */
const DEFAULT_HINTS: Partial<Record<ConnectorErrorCode, { hint: string; words: Words }>> = {
    auth_failed: said('provider.auth_failed', {
        hint: 'Check the connection’s credentials, and set them again.'
    }),
    permission_denied: said('provider.permission_denied', {
        hint: 'Check what the connection’s app or account may do at the provider.'
    }),
    not_found: said('provider.not_found', {
        hint: 'Check the names and addresses in the settings, and that the connection’s account can see them.'
    }),
    invalid_request: said('provider.invalid_request', {
        hint: 'Check the settings against what the provider accepts.'
    }),
    conflict: said('provider.conflict', {
        hint: 'Check its state at the provider before you try again.'
    }),
    rate_limited: said('provider.rate_limited', {
        hint: 'Wait for the provider’s rate limit to pass, then try again.'
    }),
    unavailable: said('provider.unavailable', {
        hint: 'The provider is having trouble. Check there whether anything already happened before you try again.'
    }),
    // Only HTTP 413 leads here from a response: the request was too large, not the answer.
    response_too_large: said('provider.response_too_large', {
        hint: 'The request was too large for the provider: send fewer or smaller inputs, or a smaller card.'
    }),
    unknown: said('provider.unknown', {
        hint: 'Check at the provider whether anything already happened before you try again; if it keeps happening, check the address and any proxy between Grant and the provider.'
    })
}

/** The codes whose default hint says to look at the provider first. */
const HINTS_THAT_LOOK_FIRST: ReadonlySet<ConnectorErrorCode> = new Set(['conflict', 'unavailable', 'unknown'])

/** A ConnectorError's message and hint, both in Grant's own words. */
export const saidOf = (error: ConnectorError) => `${error.message} ${error.options.hint ?? ''}`.trim()

/** `saidOf` with what names each of the two, where Grant names one: what the message is, then what to do. */
export function checkSaid(error: ConnectorError) {
    const { hint, words: named } = error.options
    const { words } = joined(
        [{ message: error.message, words: named }],
        hint === undefined ? [] : [{ hint, words: named }]
    )
    // The two are one string here: a side with no id is listed too, or only the other would be said.
    const whole = words && {
        message: words.message ?? [{ english: error.message }],
        ...(hint !== undefined && { hint: words.hint ?? [{ english: hint }] })
    }

    return { message: saidOf(error), ...(whole && { words: whole }) }
}

const CLASS_NAME = /^[A-Za-z_$][\w$]{0,63}$/

/** The class of a thrown value, which may be logged where its message may not. */
export function classNameOf(value: unknown): string | undefined {
    if (typeof value !== 'object' || value === null) return undefined
    try {
        // From the prototype: a `constructor` property of the value itself is data, not its class.
        const name: unknown = Object.getPrototypeOf(value)?.constructor?.name
        return typeof name === 'string' && CLASS_NAME.test(name) ? name : undefined
    } catch {
        return undefined
    }
}

/**
 * What a health check says of what was thrown: a ConnectorError's words. Anything else gets a fixed
 * sentence, and its class goes to the log: the checks already found are kept, and its text is not shown.
 */
export function checkFailure(error: unknown, check: string, log: Logger) {
    if (error instanceof ConnectorError) return checkSaid(error)

    log.warn('A connection check failed unexpectedly', { check, errorName: classNameOf(error) })
    const { message, words } = said('connection_check.unexpected', {
        message:
            'Grant met an unexpected error during this check. Test again; if it keeps failing, see the server log.'
    })

    return { message, words }
}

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
