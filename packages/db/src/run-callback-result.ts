// SPDX-License-Identifier: Apache-2.0

import {
    CALLBACK_STATUSES,
    type CallbackResultEvidence,
    isStorableText,
    type RunResult
} from '@grantgate/core'
import { isUuid } from './config-store.ts'

/**
 * Trusted evidence from callback authentication and result policy, never from the callback body: the
 * database checks all of it again when it writes. `expiresAt` is the non-null guardedCallbackDeadline from
 * the same stored run detail as the other evidence.
 */
export type EvaluatedCallbackResult = CallbackResultEvidence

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

/**
 * The SQLSTATE of a driver error, or of the one Drizzle wraps. Nothing else of the error is returned. The
 * digit every SQLSTATE PostgreSQL raises has keeps out Node codes of the same length, such as `EPIPE`.
 */
export function sqlState(error: unknown): string | undefined {
    const cause = (error as { cause?: unknown } | null | undefined)?.cause
    for (const candidate of [error, cause]) {
        const code = (candidate as { code?: unknown } | null | undefined)?.code
        if (typeof code === 'string' && /^(?=.*[0-9])[0-9A-Z]{5}$/.test(code)) return code
    }
    return undefined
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
    // The route refuses such text first; keep the store's own check for any other caller.
    const validText = (value: unknown): value is string => typeof value === 'string' && isStorableText(value)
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
