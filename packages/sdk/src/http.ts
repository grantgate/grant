// SPDX-License-Identifier: Apache-2.0
// Calling Grant: one POST with a bearer token, and Grant's problem documents (09 §14) turned into errors that
// say what to fix. The token goes only in the Authorization header and is never part of an error.

export const API_BASE_PATH = '/api/v1'

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>

export class GrantApiError extends Error {
    readonly status: number
    readonly code: string

    constructor(status: number, code: string, message: string) {
        super(message)
        this.name = 'GrantApiError'
        this.status = status
        this.code = code
    }
}

/** POSTs `body` as JSON; answers the parsed JSON of a 2xx, throws GrantApiError otherwise. */
export async function postJson(
    url: string,
    token: string,
    body: unknown,
    fetch: FetchLike
): Promise<{ status: number; body: Record<string, unknown> }> {
    const response = await fetch(url, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            accept: 'application/json'
        },
        body: JSON.stringify(body)
    })
    const text = await response.text()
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

        throw new GrantApiError(response.status, code, `${detail}${errors}${hint}`)
    }

    return { status: response.status, body: parsed }
}
