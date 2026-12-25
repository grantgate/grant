// SPDX-License-Identifier: Apache-2.0
// Calling Grant: one POST with a bearer token, and Grant's problem documents (09 §14) turned into errors that
// say what to fix. The token goes only in the Authorization header and is never part of an error.

export const API_BASE_PATH = '/api/v1'

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>

/** What a token can be: printable ASCII without spaces, as a header value needs. */
const TOKEN = /^[\x21-\x7e]+$/

export class GrantApiError extends Error {
    readonly status: number
    readonly code: string
    /** The seconds a refusal asked to wait before the call is sent again (`Retry-After`), if it did. */
    readonly retryAfter?: number

    constructor(status: number, code: string, message: string, retryAfter?: number) {
        super(message)
        this.name = 'GrantApiError'
        this.status = status
        this.code = code
        this.retryAfter = retryAfter
    }
}

/** Where a call's token and URL came from, so its errors point at what the user can change. */
export interface CallSource {
    /** The error code for a token that cannot be sent: `usage` when the user set it. */
    tokenCode: string
    /** What to do about such a token: `Set GRANT_TOKEN to the token exactly as Grant showed it.` */
    tokenFix: string
    /** What holds the URL: `GRANT_URL`. */
    url: string
}

/** POSTs `body` as JSON; answers the parsed JSON of a 2xx, throws GrantApiError otherwise. */
export async function postJson(
    url: string,
    token: string,
    body: unknown,
    fetch: FetchLike,
    source: CallSource
): Promise<{ status: number; body: Record<string, unknown> }> {
    // Checked here, not left to fetch: its error for a bad header value quotes the header, token and all.
    if (!TOKEN.test(token)) {
        throw new GrantApiError(
            0,
            source.tokenCode,
            `The token has a space, line break or other character no token has. ${source.tokenFix}`
        )
    }

    const where = new URL(url).origin
    let response: Response
    let text: string

    try {
        response = await fetch(url, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${token}`,
                'content-type': 'application/json',
                accept: 'application/json'
            },
            body: JSON.stringify(body)
        })
        // A connection that drops after the headers fails here, and is the same failure.
        text = await response.text()
    } catch (error) {
        // Node's `fetch failed` names nothing: the cause (DNS, refused, TLS) does. The token is never in it,
        // and is taken out in case a runtime ever puts it there.
        const cause = (error as { cause?: { message?: unknown } }).cause?.message
        const reason = String(typeof cause === 'string' ? cause : (error as Error).message).replaceAll(
            token,
            '…'
        )

        throw new GrantApiError(
            0,
            'unreachable',
            `Could not get an answer from Grant at ${where}: ${reason}. Check ${source.url} and that this machine can reach it.`
        )
    }

    let parsed: Record<string, unknown> = {}

    try {
        const value: unknown = JSON.parse(text)

        // `null` or a list is not Grant's answer either.
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            parsed = value as Record<string, unknown>
        }
    } catch {
        // Not JSON: a proxy answered. Reported below with the status.
    }

    if (!response.ok) {
        const detail =
            typeof parsed.detail === 'string' ? parsed.detail : `Grant answered HTTP ${response.status}.`
        const code = typeof parsed.code === 'string' ? parsed.code : 'http_error'
        const errors = Array.isArray(parsed.errors)
            ? ` ${(parsed.errors as Array<{ pointer?: string; message?: string }>)
                  .map((issue) => `${issue.pointer}: ${issue.message}`)
                  .join('; ')}`
            : ''
        const hint = typeof parsed.hint === 'string' ? ` ${parsed.hint}` : ''
        // Seconds only: a date, which HTTP also allows, is left to the caller's own wait.
        const wait = response.headers.get('retry-after') ?? ''

        throw new GrantApiError(
            response.status,
            code,
            `${detail}${errors}${hint}`,
            /^\d+$/.test(wait) ? Number(wait) : undefined
        )
    }

    return { status: response.status, body: parsed }
}
