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

/** A hash no token matches, so a missing run costs the same work as a wrong token. */
const NO_HASH = '0'.repeat(64)

export interface CallbackPorts {
    runs: RunRepository
    tokens: RunTokens
    clock: Clock
}

export type CallbackError =
    | { ok: false; status: 401; code: 'auth.unauthenticated'; detail: string }
    | { ok: false; status: 409; code: 'run.invalid_transition'; detail: string }
    /** The run kept changing while the result was being written: nothing was recorded, send it again. */
    | { ok: false; status: 503; code: 'run.busy'; detail: string }

export type CallbackResult = { ok: true; run: RunDetail } | CallbackError

declare const authenticated: unique symbol

/** A run whose token was checked. Only `authenticateRunToken` makes one. */
export type AuthenticatedRun = RunDetail & { readonly [authenticated]: true }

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

/**
 * Checks the token before anything reads the request body. One answer for a wrong token, another run's
 * token, a missing run and an expired token, so a caller learns nothing about runs it has no token for.
 */
export async function authenticateRunToken(
    ports: CallbackPorts,
    runId: string,
    token: string
): Promise<{ ok: true; run: AuthenticatedRun } | CallbackError> {
    const run = await ports.runs.getRunDetail(runId)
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

/** Whether `finish` may record `to` on a run in its current status, and whether that is a late result. */
function finishable(run: RunDetail, to: CallbackStatus): { late: boolean } | undefined {
    if (run.status === 'queued' || run.status === 'running') {
        // queued: the workflow can finish before the dispatch response arrives, or while correlating.
        return { late: false }
    }

    // A real result that arrives after the timeout replaces it (D-10.6); cancelling a timed-out run does not.
    if (run.status === 'timed_out' && to !== 'cancelled') {
        return { late: true }
    }

    return lostDispatch(run) ? { late: true } : undefined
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
    const { id, orgId } = authenticatedRun
    const authenticatedHash = credentialKey(ports.tokens, authenticatedRun.callbackTokenHash)
    const credentialValid = (run: RunDetail, now: Date) =>
        authenticatedHash !== null &&
        run.id === id &&
        run.orgId === orgId &&
        credentialKey(ports.tokens, run.callbackTokenHash) === authenticatedHash &&
        tokenIsLive(run.callbackTokenExpiresAt, () => now)
    let run: RunDetail = authenticatedRun

    for (let attempt = 0; attempt < FINISH_ATTEMPTS; attempt++) {
        const now = new Date(timestamp(ports.clock.now()))
        if (!credentialValid(run, now)) return unauthenticated
        const allowed = finishable(run, input.status)

        if (!allowed) {
            return conflict(
                run,
                attempt === 0
                    ? 'Its result was already recorded, so this one was ignored.'
                    : 'Another result was recorded first.'
            )
        }

        // Bind the write to the version whose callback credential and state were checked.
        const won = await ports.runs.transition({
            id: run.id,
            from: [run.status],
            to: input.status,
            expectedVersion: run.version,
            now,
            patch: {
                finishedAt: now,
                nextReconcileAt: null,
                dispatchUncertain: false,
                ...(run.startedAt === null && { startedAt: now }),
                // A new result: nothing of a timeout or failed dispatch it replaces is kept.
                result: { conclusion: input.status, ...details }
            },
            events: [
                {
                    type: allowed.late ? 'late_update' : 'status_changed',
                    fromStatus: run.status,
                    toStatus: input.status,
                    actor: 'run_token',
                    payload: { source: 'callback', ...details }
                }
            ]
        })

        if (won) {
            // The result is stored. If the run vanished right after, say what was recorded, not 401.
            const current = await ports.runs.getRunDetail(run.id)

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

        const current = await ports.runs.getRunDetail(id)

        if (!current || !credentialValid(current, ports.clock.now())) {
            // The run disappeared or moved on to another dispatch attempt.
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
