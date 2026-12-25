// SPDX-License-Identifier: Apache-2.0
// Reporting a run's result from inside the workflow, with the GRANT_CONTEXT the executor passed in
// (.plan/09 §7.5, 11 §17.5). The run token is sent only to the context's callback URL and never printed.

import { type FetchLike, GrantApiError, postJson } from './http.ts'

export { type FetchLike, GrantApiError }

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

const fail = (message: string): never => {
    throw new GrantApiError(0, 'grant_context.invalid', message)
}

/** Parses GRANT_CONTEXT, with an error that says what to fix. Never echoes the token. */
export function parseGrantContext(raw: string | undefined): GrantContext {
    if (!raw || raw.trim() === '') {
        return fail(
            'GRANT_CONTEXT is not set. In GitHub Actions, declare grant_context under on.workflow_dispatch.inputs and start the run from Grant: the CLI then reads it from the run. To pass it as env GRANT_CONTEXT instead, first mask its token with ::add-mask:: in an earlier step, or the log of the step shows it.'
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
    const key = value.trim().toLowerCase()
    return Object.hasOwn(JOB_STATUSES, key) ? JOB_STATUSES[key] : undefined
}

/** The run token and callback URL come from GRANT_CONTEXT, which the user passes on, not writes. */
const CONTEXT_SOURCE = {
    tokenCode: 'grant_context.invalid',
    tokenFix: 'Pass the grant_context input to this step unchanged.',
    url: "GRANT_CONTEXT's callbackUrl"
}

async function post(context: GrantContext, path: 'finish' | 'events', body: unknown, fetch: FetchLike) {
    const { status, body: parsed } = await postJson(
        `${context.callbackUrl.replace(/\/+$/, '')}/${path}`,
        context.token,
        body,
        fetch,
        CONTEXT_SOURCE
    )
    const run = parsed.run as { id?: unknown; number?: unknown; status?: unknown } | undefined

    if (typeof run?.number !== 'number' || typeof run.status !== 'string') {
        // A proxy or a sign-in page answered instead of Grant.
        throw new GrantApiError(
            status,
            'unexpected_response',
            `${context.callbackUrl} answered HTTP ${status} but not as Grant does. Check that GRANT_CONTEXT's callbackUrl reaches Grant directly.`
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
