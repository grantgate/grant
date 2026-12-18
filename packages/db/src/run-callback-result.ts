// SPDX-License-Identifier: Apache-2.0

import { CALLBACK_STATUSES, type CallbackStatus, type RunLink, type RunResult } from '@grantgate/core'
import { isUuid } from './config-store.ts'

/** Trusted evidence from callback authentication and result policy, never from the callback body. */
export interface EvaluatedCallbackResult {
    runId: string
    orgId: string
    projectId: string
    releaseId: string
    version: number
    from: 'queued' | 'running' | 'timed_out' | 'dispatch_failed'
    to: CallbackStatus
    /** Exact stored hash, not the normalized comparison key. */
    hash: string
    /** The non-null guardedCallbackDeadline from the same stored run detail as the other evidence. */
    expiresAt: Date
    note?: string
    links?: readonly RunLink[]
}

export class CallbackResultBusyError extends Error {
    readonly code = 'run.busy'

    constructor() {
        super('The run is busy. Retry recording the callback result.')
    }
}

/** Recognize rolled-back PostgreSQL contention without exposing driver exception messages. */
export function isCallbackResultBusy(error: unknown): boolean {
    const inner = error instanceof Error ? error.cause : undefined
    return [error, inner].some((candidate) => {
        const code = (candidate as { code?: unknown } | null | undefined)?.code
        // A cancelled statement (including statement_timeout) rolls back the transaction too.
        return code === '55P03' || code === '40P01' || code === '57014'
    })
}

/** Validate and capture the values before acquiring a database lock. */
export function prepareCallbackResult(input: EvaluatedCallbackResult) {
    const { runId, orgId, projectId, releaseId, version, from, to, hash, expiresAt, note, links } = input
    const late = from === 'timed_out' || from === 'dispatch_failed'
    if (
        ![runId, orgId, projectId, releaseId].every((id) => typeof id === 'string' && isUuid(id)) ||
        !Number.isInteger(version) ||
        version < 1 ||
        version >= 2_147_483_647 ||
        (from !== 'queued' && from !== 'running' && !late) ||
        !CALLBACK_STATUSES.includes(to) ||
        (from === 'timed_out' && to === 'cancelled') ||
        typeof hash !== 'string' ||
        hash.length !== 64 ||
        !/^[0-9a-f]{64}$/i.test(hash)
    )
        return undefined
    let deadline: string
    try {
        deadline = Date.prototype.toISOString.call(expiresAt)
    } catch {
        return undefined
    }
    // All supported writers use four-digit UTC ISO deadlines. Compare the exact value, not a coerced date.
    if (deadline.length !== 24 || deadline.startsWith('0000-')) return undefined
    // Match PostgreSQL JSONB's text domain on every dialect and reject sparse link arrays.
    const validText = (value: unknown): value is string =>
        typeof value === 'string' && !value.includes('\u0000') && !/[\uD800-\uDFFF]/u.test(value)
    const result: RunResult = { conclusion: to }
    if (note !== undefined) {
        if (!validText(note)) throw new Error('Callback note must be valid Unicode text without NUL.')
        result.note = note
    }
    if (links !== undefined) {
        if (!Array.isArray(links)) throw new Error('Callback links must be a list of labels and URLs.')
        result.links = []
        for (const link of links) {
            const { label, url } = link ?? {}
            if (!validText(label) || !validText(url)) {
                throw new Error('Callback link labels and URLs must be valid Unicode text without NUL.')
            }
            result.links.push({ label, url })
        }
    }
    const payload = JSON.stringify({
        source: 'callback',
        ...(result.note !== undefined && { note: result.note }),
        ...(result.links !== undefined && { links: result.links })
    })
    // The full validated result remains visible on the run; keep the audit row bounded.
    const auditPayload =
        new TextEncoder().encode(payload).length <= 16_000
            ? payload
            : JSON.stringify({ source: 'callback', detailsOmitted: true })
    return {
        runId,
        orgId,
        projectId,
        releaseId,
        version,
        from,
        to,
        hash,
        deadline,
        type: late ? 'late_update' : 'status_changed',
        result: JSON.stringify(result),
        payload: auditPayload
    }
}
