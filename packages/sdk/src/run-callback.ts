// SPDX-License-Identifier: Apache-2.0
// Reporting a run's result from inside the workflow, with the GRANT_CONTEXT the executor passed in
// (.plan/09 §7.5, 11 §17.5). The run token is sent only to the context's callback URL and never printed.

export interface GrantContext {
    v: 1
    runId: string
    runUrl: string
    callbackUrl: string
    token: string
}

export type RunResultStatus = 'succeeded' | 'failed' | 'cancelled'

export interface RunLink {
    label: string
    url: string
}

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

const fail = (message: string): never => {
    throw new GrantApiError(0, 'grant_context.invalid', message)
}

/** Parses GRANT_CONTEXT, with an error that says what to fix. Never echoes the token. */
export function parseGrantContext(raw: string | undefined): GrantContext {
    if (!raw || raw.trim() === '') {
        return fail(
            'GRANT_CONTEXT is not set. Pass the grant_context input to this step as env GRANT_CONTEXT.'
        )
    }

    let value: unknown

    try {
        value = JSON.parse(raw)
    } catch {
        return fail('GRANT_CONTEXT is not JSON. Pass the grant_context input unchanged.')
    }

    const { v, runId, runUrl, callbackUrl, token } = (value ?? {}) as Record<string, unknown>

    if (v !== 1) {
        return fail(
            `GRANT_CONTEXT version ${typeof v === 'number' ? v : '(not a number)'} is not supported. Update @grantgate/cli.`
        )
    }

    for (const [name, field] of Object.entries({ runId, runUrl, callbackUrl, token })) {
        if (typeof field !== 'string' || field === '') {
            return fail(`GRANT_CONTEXT has no ${name}. Pass the grant_context input unchanged.`)
        }
    }

    let url: URL

    try {
        url = new URL(callbackUrl as string)
    } catch {
        return fail('GRANT_CONTEXT has an invalid callbackUrl.')
    }

    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        return fail('GRANT_CONTEXT callbackUrl must be an http(s) URL.')
    }

    return { v: 1, runId, runUrl, callbackUrl, token } as GrantContext
}

const JOB_STATUSES: Record<string, RunResultStatus> = {
    success: 'succeeded',
    succeeded: 'succeeded',
    failure: 'failed',
    failed: 'failed',
    cancelled: 'cancelled',
    canceled: 'cancelled'
}

/** GitHub's `job.status` (success, failure, cancelled) or Grant's own names. */
export function toRunResultStatus(value: string): RunResultStatus | undefined {
    return JOB_STATUSES[value.trim().toLowerCase()]
}

async function post(context: GrantContext, path: 'finish' | 'events', body: unknown, fetch: FetchLike) {
    const response = await fetch(`${context.callbackUrl.replace(/\/+$/, '')}/${path}`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${context.token}`,
            'content-type': 'application/json',
            accept: 'application/json'
        },
        body: JSON.stringify(body)
    })
    const text = await response.text()
    let parsed: Record<string, unknown> = {}

    try {
        parsed = JSON.parse(text) as Record<string, unknown>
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

        throw new GrantApiError(response.status, code, `${detail}${errors}`)
    }

    const run = parsed.run as { id?: unknown; number?: unknown; status?: unknown } | undefined

    if (typeof run?.number !== 'number' || typeof run.status !== 'string') {
        // A proxy or a sign-in page answered instead of Grant.
        throw new GrantApiError(
            response.status,
            'unexpected_response',
            `${context.callbackUrl} answered HTTP ${response.status} but not as Grant does. Check that GRANT_CONTEXT's callbackUrl reaches Grant directly.`
        )
    }

    return run as { id: string; number: number; status: string }
}

export function reportRunFinish(
    context: GrantContext,
    result: { status: RunResultStatus; note?: string; links?: RunLink[] },
    fetch: FetchLike = globalThis.fetch
) {
    return post(context, 'finish', result, fetch)
}

export function reportRunEvent(
    context: GrantContext,
    event: { note?: string; links?: RunLink[] },
    fetch: FetchLike = globalThis.fetch
) {
    return post(context, 'events', event, fetch)
}
