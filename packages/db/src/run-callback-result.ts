// SPDX-License-Identifier: Apache-2.0

import {
    CALLBACK_STATUSES,
    type CallbackEventEvidence,
    type CallbackMismatch,
    type CallbackResultEvidence,
    type CallbackStartEvidence,
    isStorableText,
    type ReportedBy,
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

/** Code points of a report's note kept where its audit row is too long: 8,000 bytes at the most. */
const KEPT_NOTE = 2000

/** Recognize rolled-back PostgreSQL contention without exposing driver exception messages. */
export function isPgWriteBusy(error: unknown): boolean {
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
export const sqlState = (error: unknown) => driverCode(error, /^(?=.*[0-9])[0-9A-Z]{5}$/)

/**
 * The SQLite result code of a driver error, or of the one Drizzle wraps. Nothing else of the error is
 * returned. D1 errors have no such code.
 */
export const sqliteCode = (error: unknown) => driverCode(error, /^SQLITE_[A-Z0-9_]+$/)

/**
 * SQLITE_BUSY or one of its extended codes. From a SQLite callback or decision writer it means nothing was
 * committed: all its writes are in one transaction, and a busy statement or COMMIT leaves that to be rolled
 * back.
 */
export const isSqliteBusy = (code: string | undefined) => /^SQLITE_BUSY(_|$)/.test(code ?? '')

function driverCode(error: unknown, shape: RegExp): string | undefined {
    const cause = (error as { cause?: unknown } | null | undefined)?.cause
    for (const candidate of [error, cause]) {
        const code = (candidate as { code?: unknown } | null | undefined)?.code
        if (typeof code === 'string' && shape.test(code)) return code
    }
    return undefined
}

/** The checked identity and credential that callback writes compare, or undefined when unusable. */
function prepareCredential(input: CallbackEventEvidence) {
    const { runId, orgId, projectId, releaseId, hash, expiresAt } = input
    if (
        ![runId, orgId, projectId, releaseId].every((id) => typeof id === 'string' && isUuid(id)) ||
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
    return { runId, orgId, projectId, releaseId, hash, deadline }
}

export type CallbackCredential = NonNullable<ReturnType<typeof prepareCredential>>

/** A checked copy of the note and links. */
function prepareDetails({ note, links }: CallbackEventEvidence): Omit<RunResult, 'conclusion'> {
    // The route refuses such text first; keep the store's own check for any other caller.
    const validText = (value: unknown): value is string => typeof value === 'string' && isStorableText(value)
    const details: Omit<RunResult, 'conclusion'> = {}
    if (note !== undefined) {
        if (!validText(note)) throw new Error('Callback note must be valid Unicode text without NUL.')
        details.note = note
    }
    if (links !== undefined) {
        if (!Array.isArray(links)) throw new Error('Callback links must be a list of labels and URLs.')
        details.links = []
        for (const link of links) {
            const { label, url } = link ?? {}
            if (!validText(label) || !validText(url)) {
                throw new Error('Callback link labels and URLs must be valid Unicode text without NUL.')
            }
            details.links.push({ label, url })
        }
    }
    return details
}

/**
 * Who a write is recorded as, and what its payload says of them: the run's token unless another reporter is
 * named. Their words are stored as given, so they are checked as a note is.
 */
function reporterOf(by: ReportedBy | undefined) {
    if (by === undefined) return { actor: 'run_token', said: undefined }
    const { source, report, takenSince, status, title, requestedBy } = by
    const words = [report, title ?? '', requestedBy ?? '']
    if (
        source !== 'legacy_shim' ||
        !CALLBACK_STATUSES.includes(status) ||
        !words.every((word) => typeof word === 'string' && isStorableText(word))
    ) {
        throw new Error('Who reported a result must be named in valid Unicode text without NUL.')
    }
    const said = {
        source,
        report,
        status,
        ...(title !== undefined && { title }),
        ...(requestedBy !== undefined && { requestedBy })
    }
    // Throws for a time that is none, as the writers that compare it must.
    const since = Date.prototype.toISOString.call(takenSince)
    return { actor: `system:${source}`, said, told: { report, since } }
}

/** Validate and capture the values of an event append. */
export function prepareCallbackEvent(input: CallbackEventEvidence) {
    const credential = prepareCredential(input)
    const late = input.afterCancel?.status
    const status = late ?? input.reported
    if (!credential || (status !== undefined && !CALLBACK_STATUSES.includes(status))) return undefined
    const { actor, said, told } = reporterOf(input.by)
    return {
        ...credential,
        actor,
        told,
        redraw: input.by?.redraw,
        afterCancel: input.afterCancel !== undefined,
        type: late === undefined ? 'callback_event' : 'late_update',
        payload: JSON.stringify({
            ...(status !== undefined && { status }),
            ...prepareDetails(input),
            ...said
        })
    }
}

/** The ids and status of a mismatch, or undefined when unusable. */
export function prepareCallbackMismatch({ runId, orgId, reported }: CallbackMismatch) {
    const usable = [runId, orgId].every((id) => typeof id === 'string' && isUuid(id))
    return usable && CALLBACK_STATUSES.includes(reported) ? { runId, orgId, reported } : undefined
}

/** Validate and capture the values of a start that a report proved. */
export function prepareCallbackStart(input: CallbackStartEvidence) {
    const credential = prepareCredential(input)
    const { version, startedAt } = input
    let started: string
    try {
        started = Date.prototype.toISOString.call(startedAt)
    } catch {
        return undefined
    }
    if (
        !credential ||
        !Number.isInteger(version) ||
        version < 1 ||
        version >= 2_147_483_647 ||
        started.length !== 24 ||
        started.startsWith('0000-')
    )
        return undefined
    const { links } = prepareDetails(input)
    const { actor, said } = reporterOf(input.by)
    return {
        ...credential,
        actor,
        version,
        started,
        links: links?.length ? JSON.stringify(links) : undefined,
        // Without the report: a start alone does not take it, its note or result does.
        payload: JSON.stringify({ source: said?.source ?? 'callback' })
    }
}

/** Validate and capture the values before acquiring a database lock. */
export function prepareCallbackResult(input: EvaluatedCallbackResult) {
    const { version, from, to } = input
    const late = from === 'timed_out' || from === 'dispatch_failed'
    const credential = prepareCredential(input)
    if (
        !credential ||
        !Number.isInteger(version) ||
        version < 1 ||
        version >= 2_147_483_647 ||
        (from !== 'queued' && from !== 'running' && !late) ||
        !CALLBACK_STATUSES.includes(to) ||
        (from === 'timed_out' && to === 'cancelled')
    )
        return undefined
    const result: RunResult = { conclusion: to, ...prepareDetails(input) }
    const { actor, said } = reporterOf(input.by)
    const payload = JSON.stringify({
        source: 'callback',
        ...said,
        ...(result.note !== undefined && { note: result.note }),
        ...(result.links !== undefined && { links: result.links })
    })
    // The full validated result remains visible on the run; keep the audit row bounded. A run card reads a
    // report's words from this row, so they stay: the title, and far more of the note than a card shows.
    const kept = said && {
        report: said.report,
        status: said.status,
        ...(said.title !== undefined && { title: said.title }),
        ...(result.note !== undefined && { note: [...result.note].slice(0, KEPT_NOTE).join('') })
    }
    const auditPayload =
        new TextEncoder().encode(payload).length <= 16_000
            ? payload
            : JSON.stringify({ source: said?.source ?? 'callback', ...kept, detailsOmitted: true })
    return {
        ...credential,
        actor,
        version,
        from,
        to,
        type: late ? 'late_update' : 'status_changed',
        result: JSON.stringify(result),
        payload: auditPayload
    }
}
