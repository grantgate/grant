// SPDX-License-Identifier: Apache-2.0
// Results reported by the workflow itself with its run token (.plan/09 §7.5, 12 §9). The token is the
// only credential: it is checked against the stored hash in constant time, and it works for this one run
// only, until it expires.

import type { Clock, RunDetail, RunLink, RunRepository, RunTokens } from './ports.ts'

/** Statuses a workflow may report with `finish`. */
export const CALLBACK_STATUSES = ['succeeded', 'failed', 'cancelled'] as const
export type CallbackStatus = (typeof CALLBACK_STATUSES)[number]

/** `events` still works this long after the run finished, for logs that arrive late (12 §9). */
export const EVENTS_GRACE_MS = 15 * 60_000

/**
 * Text every supported database stores in JSON as sent. PostgreSQL's JSONB refuses NUL and unpaired
 * surrogates, so the adapters refuse them too; validate at the edge to name the field to fix.
 */
export const isStorableText = (value: string): boolean =>
    !value.includes('\u0000') && !/[\uD800-\uDFFF]/u.test(value)

/** A hash no token matches, so a missing run costs the same work as a wrong token. */
const NO_HASH = '0'.repeat(64)

/**
 * A run detail as a store that guards callback results reads it: the last three fields are what its guarded
 * writes check again against the current row.
 */
export type GuardedRunDetail = RunDetail & {
    projectId: string
    releaseId: string
    /** Null when the stored deadline cannot be compared exactly, so no guarded write may use it. */
    guardedCallbackDeadline: Date | null
}

/**
 * Trusted evidence for a guarded callback write, read from one run detail after its token was checked.
 * Nothing in it comes from the request body, and the store checks all of it again when it writes.
 */
export interface CallbackResultEvidence {
    runId: string
    orgId: string
    projectId: string
    releaseId: string
    version: number
    from: 'queued' | 'running' | 'timed_out' | 'dispatch_failed'
    to: CallbackStatus
    /** The exact stored hash, not a normalized comparison key. */
    hash: string
    /** The guardedCallbackDeadline read with the rest of the evidence. */
    expiresAt: Date
    note?: string
    links?: readonly RunLink[]
}

/**
 * The store's guarded callback result writer. Unlike a conditional transition, it checks the run's project
 * and release and the database clock while it writes, so a credential that expired or a run that moved while
 * the request waited records nothing.
 */
export interface GuardedCallbackResults {
    getRunDetail(id: string): Promise<GuardedRunDetail | undefined>
    /**
     * Writes the result and its audit event together. True only when both were written. False when nothing
     * was written because the run, its version, its credential, its scope or the database clock no longer
     * match the evidence. A thrown error means the store could not finish the write: `code: 'run.busy'`
     * when it rolled back, and otherwise an outcome the caller must treat as unconfirmed.
     * When the audit payload is over 16,000 bytes the event stores `detailsOmitted: true` instead; the
     * full note and links stay in the run's result.
     */
    commitCallbackResult(input: CallbackResultEvidence): Promise<boolean>
}

/**
 * What an operator should know and the caller is not told. Log it and never send it to the caller: a store
 * error may quote SQL. An issue carries no token, hash, note or links.
 */
export type CallbackResultIssue =
    /** `commitCallbackResult` threw: it rolled back for contention (`run.busy`), or the outcome is unknown. */
    | { kind: 'unconfirmed'; runId: string; error: unknown }
    /**
     * The store refused a result for a run that did not move and a token this clock still accepts, or the
     * stored deadline cannot be compared. The caller only sees a 401. Ordinarily the token expired on the
     * database clock; otherwise the run's project or release is gone, or its stored timestamps are ones the
     * guarded writer cannot compare.
     */
    | { kind: 'refused'; runId: string }
    /**
     * Reading the run back failed. `recorded` true: after the result was written, so the caller is still told
     * it succeeded. False: after the store refused the write, so nothing was recorded and the caller is told
     * to send it again.
     */
    | { kind: 'unread'; runId: string; error: unknown; recorded: boolean }

export interface CallbackPorts {
    /** Plain run access, used by `events` until that write is guarded too. */
    runs: RunRepository
    /** The guarded result writer of the same store as `runs`. */
    results: GuardedCallbackResults
    tokens: RunTokens
    clock: Clock
    /**
     * Receives each {@link CallbackResultIssue}: log it, never send it to the caller. Required, so that a
     * composition that forgets it does not compile and lose failures. It is not awaited, and what it throws
     * or rejects with is ignored.
     */
    onResultIssue(issue: CallbackResultIssue): void | Promise<void>
}

export type CallbackError =
    | { ok: false; status: 401; code: 'auth.unauthenticated'; detail: string }
    | { ok: false; status: 409; code: 'run.invalid_transition'; detail: string }
    /**
     * The result was not confirmed: `detail` says whether nothing was recorded or the outcome is unknown.
     * Sending it again is safe; a resend can answer 409 if the first one was in fact recorded.
     */
    | { ok: false; status: 503; code: 'run.busy'; detail: string }

export type CallbackResult = { ok: true; run: RunDetail } | CallbackError

declare const authenticated: unique symbol

/** A run whose token was checked. Only `authenticateRunToken` makes one. */
export type AuthenticatedRun = GuardedRunDetail & { readonly [authenticated]: true }

export interface FinishInput {
    status: CallbackStatus
    note?: string
    links?: RunLink[]
}

export interface EventInput {
    note?: string
    links?: RunLink[]
}

const unauthenticated: CallbackError = {
    ok: false,
    status: 401,
    code: 'auth.unauthenticated',
    detail: 'The run token is missing, wrong or expired. Use the GRANT_CONTEXT of this run.'
}

const timestamp = (value: unknown): number => {
    try {
        return Date.prototype.getTime.call(value)
    } catch {
        return NaN
    }
}

const credentialKey = (tokens: RunTokens, hash: unknown): string | null => {
    if (typeof hash !== 'string' || hash.length === 0) return null
    return tokens.normalizeHash ? tokens.normalizeHash(hash) : hash
}

const tokenIsLive = (expiresAt: Date | null | undefined, now: () => Date): boolean => {
    const deadline = timestamp(expiresAt)
    return Number.isFinite(deadline) && timestamp(now()) < deadline
}

/** A hook that throws or rejects must not change the answer, and is not awaited so it cannot delay it. */
const report = (ports: CallbackPorts, issue: CallbackResultIssue): void => {
    try {
        Promise.resolve(ports.onResultIssue(issue)).catch(() => {
            // A failed log line is dropped, like a throw below.
        })
    } catch {
        // The caller's answer matters more than the log line.
    }
}

/**
 * Checks the token before anything reads the request body. One answer for a wrong token, another run's
 * token, a missing run and an expired token, so a caller learns nothing about runs it has no token for.
 */
export async function authenticateRunToken(
    ports: CallbackPorts,
    runId: string,
    token: string
): Promise<{ ok: true; run: AuthenticatedRun } | CallbackError> {
    const run = await ports.results.getRunDetail(runId)
    // Bind verification to the actual stored identity and hash, even if an adapter shares its row.
    const id = run?.id
    const orgId = run?.orgId
    const storedHash = run?.callbackTokenHash
    const hash = credentialKey(ports.tokens, storedHash)
    const matches = await ports.tokens.verify(token, hash !== null && storedHash ? storedHash : NO_HASH)

    if (
        !run ||
        hash === null ||
        !matches ||
        !tokenIsLive(run.callbackTokenExpiresAt, () => ports.clock.now()) ||
        run.id !== id ||
        run.orgId !== orgId ||
        credentialKey(ports.tokens, run.callbackTokenHash) !== hash
    ) {
        return unauthenticated
    }

    return { ok: true, run: run as AuthenticatedRun }
}

const conflict = (run: RunDetail, detail: string): CallbackError => ({
    ok: false,
    status: 409,
    code: 'run.invalid_transition',
    detail: `Run #${run.number} is ${run.status}. ${detail}`
})

/** A dispatch Grant gave up looking for may still have started a run, which can report its result. */
const lostDispatch = (run: RunDetail) =>
    run.status === 'dispatch_failed' && run.result?.error?.code === 'correlation_timeout'

type CallbackFrom = CallbackResultEvidence['from']

/** The status `finish` records `to` from, or undefined when the run takes no such result. */
function finishable(run: RunDetail, to: CallbackStatus): CallbackFrom | undefined {
    if (run.status === 'queued' || run.status === 'running') {
        // queued: the workflow can finish before the dispatch response arrives, or while correlating.
        return run.status
    }

    // A real result that arrives after the timeout replaces it (D-10.6); cancelling a timed-out run does not.
    if (run.status === 'timed_out' && to !== 'cancelled') {
        return 'timed_out'
    }

    return lostDispatch(run) ? 'dispatch_failed' : undefined
}

/** Attempts before giving up on a run whose status keeps changing under us. */
const FINISH_ATTEMPTS = 3

export async function finishRunByCallback(
    ports: CallbackPorts,
    authenticatedRun: AuthenticatedRun,
    input: FinishInput
): Promise<CallbackResult> {
    const details = {
        ...(input.note !== undefined && { note: input.note }),
        ...(input.links !== undefined && { links: input.links })
    }
    // The token was accepted for this run in this scope: a run that moved mid-request is not finished.
    const { id, orgId, projectId, releaseId } = authenticatedRun
    const authenticatedHash = credentialKey(ports.tokens, authenticatedRun.callbackTokenHash)
    const credentialValid = (run: GuardedRunDetail, now: Date) =>
        authenticatedHash !== null &&
        run.id === id &&
        run.orgId === orgId &&
        run.projectId === projectId &&
        run.releaseId === releaseId &&
        credentialKey(ports.tokens, run.callbackTokenHash) === authenticatedHash &&
        tokenIsLive(run.callbackTokenExpiresAt, () => now)
    let run: GuardedRunDetail = authenticatedRun

    for (let attempt = 0; attempt < FINISH_ATTEMPTS; attempt++) {
        const now = new Date(timestamp(ports.clock.now()))
        if (!credentialValid(run, now)) return unauthenticated
        const from = finishable(run, input.status)

        if (!from) {
            return conflict(
                run,
                attempt === 0
                    ? 'Its result was already recorded, so this one was ignored.'
                    : 'Another result was recorded first.'
            )
        }
        // A deadline the store cannot compare exactly guards nothing.
        if (!run.guardedCallbackDeadline) {
            report(ports, { kind: 'refused', runId: id })
            return unauthenticated
        }

        let won: boolean
        try {
            // The store checks this evidence again against the current row, its scope and its own clock.
            won = await ports.results.commitCallbackResult({
                runId: run.id,
                orgId: run.orgId,
                projectId: run.projectId,
                releaseId: run.releaseId,
                version: run.version,
                from,
                to: input.status,
                hash: run.callbackTokenHash ?? '',
                expiresAt: run.guardedCallbackDeadline,
                ...details
            })
        } catch (error) {
            // Never repeat the store's error: it may quote SQL. Both outcomes ask for the same thing, and
            // sending the result again is safe because a recorded result is kept, not replaced.
            const rolledBack = (error as { code?: unknown } | null)?.code === 'run.busy'

            report(ports, { kind: 'unconfirmed', runId: id, error })
            return {
                ok: false,
                status: 503,
                code: 'run.busy',
                detail: rolledBack
                    ? `Run #${run.number} was busy. Nothing was recorded; send it again.`
                    : `Grant could not confirm that it recorded the result for run #${run.number}. Send it again: a result already recorded is kept, not replaced.`
            }
        }

        if (won) {
            // The result is stored. If reading it back fails or the run vanished right after, say what was
            // recorded, not 500 or 401.
            let current: RunDetail | undefined
            try {
                current = await ports.results.getRunDetail(run.id)
            } catch (error) {
                report(ports, { kind: 'unread', runId: id, error, recorded: true })
            }

            return {
                ok: true,
                run: current ?? {
                    ...run,
                    status: input.status,
                    finishedAt: now,
                    result: { conclusion: input.status, ...details }
                }
            }
        }

        let current: GuardedRunDetail | undefined
        try {
            current = await ports.results.getRunDetail(id)
        } catch (error) {
            // The store refused this write and every one before it, so it is safe to say nothing was recorded.
            report(ports, { kind: 'unread', runId: id, error, recorded: false })
            return {
                ok: false,
                status: 503,
                code: 'run.busy',
                detail: `Grant could not read run #${run.number} again. Nothing was recorded; send it again.`
            }
        }

        if (!current || !credentialValid(current, ports.clock.now())) {
            // The run disappeared or moved on to another dispatch attempt.
            return unauthenticated
        }

        if (current.version === run.version && current.status === run.status) {
            // Nothing moved by this clock, so the store refused on its own clock or for the run's scope.
            report(ports, { kind: 'refused', runId: id })
            return unauthenticated
        }

        run = current
    }

    return {
        ok: false,
        status: 503,
        code: 'run.busy',
        detail: `Run #${run.number} kept changing while Grant recorded the result. Nothing was recorded; send it again.`
    }
}

export async function appendRunEventByCallback(
    ports: CallbackPorts,
    run: AuthenticatedRun,
    input: EventInput
): Promise<CallbackResult> {
    const now = new Date(timestamp(ports.clock.now()))
    // Recheck the observed deadline after reading the body. The store append is not yet conditional.
    if (!tokenIsLive(run.callbackTokenExpiresAt, () => now)) return unauthenticated

    // `finishedAt` now comes from the store's clock while the grace is still measured on this clock, so a
    // guarded append that uses one clock must land before the callback routes are mounted in production.
    const active = run.status === 'queued' || run.status === 'running'
    if (!active) {
        const finishedAt = timestamp(run.finishedAt ?? run.updatedAt)
        if (!Number.isFinite(finishedAt)) {
            return conflict(run, 'Its finish time is invalid. Ask an administrator to check the run record.')
        }
        if (now.getTime() > finishedAt + EVENTS_GRACE_MS) {
            return conflict(run, 'It finished more than 15 minutes ago and takes no more events.')
        }
    }

    const added = await ports.runs.appendRunEvent(
        run.id,
        {
            type: 'callback_event',
            actor: 'run_token',
            payload: {
                ...(input.note !== undefined && { note: input.note }),
                ...(input.links !== undefined && { links: input.links })
            }
        },
        now
    )

    // The run was deleted after the token check: nothing was saved, and the token is no longer valid.
    return added ? { ok: true, run } : unauthenticated
}
