// SPDX-License-Identifier: Apache-2.0
// Dispatch safety (.plan/09 §8.4, 10 §12.1). Dispatching is not idempotent at the provider, so a dispatch
// is retried only when the request certainly never left; when Grant cannot tell, the run is marked
// uncertain and the reconciler looks for it by correlation instead of dispatching again.

import type { Clock, ExternalRunRef, RunDetail, RunRepository, RunResult, RunTokens } from './ports.ts'

/** Retries after an error that never reached the provider (09 §8.4). */
export const MAX_DISPATCH_RETRIES = 3
/** How long the reconciler looks for the run of an uncertain dispatch. */
export const CORRELATION_WINDOW_MS = 2 * 60_000
export const CORRELATION_INTERVAL_MS = 15_000
export const RECONCILE_FIRST_MS = 30_000
/**
 * How long the reconciler leaves a dispatch in flight alone before looking for its run, in case the
 * worker died after sending. Longer than SafeFetch's 30 s ceiling.
 */
export const IN_FLIGHT_GRACE_MS = 60_000
/** The run token outlives the run timeout by this much (12 §9). */
export const TOKEN_GRACE_MS = 60 * 60_000
export const DEFAULT_RUN_TIMEOUT_MS = 2 * 60 * 60_000
const DEFAULT_RATE_LIMIT_WAIT_MS = 60_000

/** What the connector reported; the composition root adapts its executor to this. */
export interface DispatchAccepted {
    externalRef?: ExternalRunRef
    state?: Record<string, unknown>
    completed?: 'succeeded'
    needsCorrelation?: boolean
}

/** The shape of a ConnectorError (11 §11), read structurally so core does not import connectors. */
interface DispatchFailure {
    code: string
    message: string
    options: {
        retryable: boolean
        sentToProvider: 'no' | 'yes' | 'unknown'
        retryAfterMs?: number
        providerStatus?: number
        hint?: string
    }
}

/** The run's executor, bound to its request by the composition root. */
export interface DispatchTarget {
    /** `token` goes into grant_context; it is never logged. */
    dispatch(token: string): Promise<DispatchAccepted>
    correlate?(since: Date): Promise<ExternalRunRef | undefined>
}

export interface DispatchPorts {
    runs: RunRepository
    tokens: RunTokens
    clock: Clock
}

export type DispatchOutcome =
    | { kind: 'running' | 'succeeded' | 'dispatch_failed' | 'uncertain' }
    | { kind: 'retry'; afterMs: number; until: Date }
    /** A redelivered job arrived before the retry already recorded on the run. */
    | { kind: 'waiting'; until: Date }
    /** The run left `queued` (cancelled, or another worker got it), or the reconciler owns it. */
    | { kind: 'skipped'; status: string }

export interface DispatchInput {
    runId: string
    target: DispatchTarget
    /** 1 for the first attempt. */
    attempt: number
    /** The job's attempt limit, if lower than the dispatch engine's own limit. */
    maxAttempts?: number
    /** Do not send if the caller's preflight used an older version of the run. */
    expectedVersion?: number
    timeoutMs?: number
    fireAndForget?: boolean
}

const isFailure = (error: unknown): error is DispatchFailure =>
    typeof error === 'object' &&
    error !== null &&
    typeof (error as DispatchFailure).code === 'string' &&
    typeof (error as DispatchFailure).options?.sentToProvider === 'string'

const failureResult = (failure: DispatchFailure): RunResult => ({
    error: {
        code: failure.code,
        message: failure.message,
        ...(failure.options.hint !== undefined && { hint: failure.options.hint }),
        ...(failure.options.providerStatus !== undefined && {
            providerStatus: failure.options.providerStatus
        })
    }
})

const actor = 'system'
const isRedirectStatus = (status: unknown): status is number =>
    typeof status === 'number' && [301, 302, 303, 307, 308].includes(status)
const isUnexpectedDispatchStatus = (status: unknown): status is number =>
    typeof status === 'number' && Number.isInteger(status) && status >= 300 && status < 400

// Workers must agree within the 15 s gap between the job timeout and its lease.
const RETRY_CLOCK_SKEW_MS = 15_000
// Reserve room for a seven-day run timeout, callback grace and queue lease.
const LAST_RETRY_MS = Date.parse('9999-12-31T23:59:59.999Z') - 8 * 86_400_000

function retryDeadline(value: unknown): Date | undefined {
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) return undefined
    const date = new Date(value)
    // Leave room for a subsequent queue lease and run deadlines within four-digit ISO timestamps.
    return date.getUTCFullYear() >= 1 && value <= LAST_RETRY_MS ? date : undefined
}

function skippedDispatch(run: RunDetail | undefined, expectedVersion?: number): DispatchOutcome {
    if (run?.dispatchUncertain) return { kind: 'skipped', status: 'uncertain' }
    if (run?.status === 'queued' && expectedVersion !== undefined && run.version !== expectedVersion) {
        return { kind: 'skipped', status: 'changed' }
    }
    return { kind: 'skipped', status: run?.status ?? 'missing' }
}

export async function dispatchRun(ports: DispatchPorts, input: DispatchInput): Promise<DispatchOutcome> {
    const {
        runId,
        target,
        attempt,
        maxAttempts = MAX_DISPATCH_RETRIES + 1,
        expectedVersion,
        timeoutMs = DEFAULT_RUN_TIMEOUT_MS,
        fireAndForget
    } = input
    const limit = Math.min(maxAttempts, MAX_DISPATCH_RETRIES + 1)
    const run = await ports.runs.getRunDetail(runId)

    if (run?.status !== 'queued' || run.dispatchUncertain) {
        return {
            kind: 'skipped',
            status: run ? (run.dispatchUncertain ? 'uncertain' : run.status) : 'missing'
        }
    }

    if (expectedVersion !== undefined && run.version !== expectedVersion) {
        return { kind: 'skipped', status: 'changed' }
    }

    if (
        !Number.isSafeInteger(attempt) ||
        attempt < 1 ||
        !Number.isSafeInteger(maxAttempts) ||
        maxAttempts < 1
    ) {
        return { kind: 'skipped', status: 'invalid_attempt' }
    }
    const now = ports.clock.now()
    if (attempt > limit) {
        return finish(
            ports,
            run,
            'dispatch_failed',
            {
                finishedAt: now,
                result: {
                    error: {
                        code: 'dispatch_attempt_limit',
                        message:
                            'Dispatch ran out of attempts. Check the job failures before starting another run.'
                    }
                }
            },
            run.version
        )
    }

    const { retryNotBeforeMs, ...executorState } = run.executorState ?? {}
    if (retryNotBeforeMs !== undefined) {
        const until = retryDeadline(retryNotBeforeMs)
        if (!until) {
            return finish(
                ports,
                run,
                'dispatch_failed',
                {
                    finishedAt: now,
                    result: {
                        error: {
                            code: 'dispatch_retry_deadline_invalid',
                            message:
                                'The stored retry deadline is invalid. Check the run before starting another one.'
                        }
                    }
                },
                run.version
            )
        }
        if (until > now) return { kind: 'waiting', until }
    }

    // The token is stored before the request leaves: the workflow may report back before the dispatch
    // response arrives (12 §9).
    const { token, hash } = await ports.tokens.issue()
    const dispatchedAt = now.toISOString()
    // Claims the dispatch: only the caller that still sees the version it read wins, and the run is marked
    // as possibly dispatched before the request leaves. A second worker (a job delivered twice, or retried
    // after its lease expired) then skips it, and if this worker dies mid-request the reconciler looks for
    // the run instead of anyone dispatching again.
    const prepared = await ports.runs.transition({
        id: run.id,
        from: ['queued'],
        to: 'queued',
        now,
        expectedVersion: run.version,
        patch: {
            dispatchUncertain: true,
            executorState: { ...executorState, dispatchedAt },
            nextReconcileAt: new Date(now.getTime() + IN_FLIGHT_GRACE_MS),
            callbackTokenHash: hash,
            callbackTokenExpiresAt: new Date(now.getTime() + timeoutMs + TOKEN_GRACE_MS),
            timeoutAt: new Date(now.getTime() + timeoutMs)
        },
        events: [{ type: 'dispatch_attempt', actor, payload: { attempt } }]
    })

    if (!prepared) {
        const current = await ports.runs.getRunDetail(run.id)

        return skippedDispatch(current, expectedVersion)
    }

    let accepted: DispatchAccepted

    try {
        accepted = await target.dispatch(token)
    } catch (error) {
        return handleFailure(ports, run, { attempt, limit }, error, dispatchedAt)
    }

    const at = ports.clock.now()
    const state = accepted.state ?? null

    if (accepted.needsCorrelation || !accepted.externalRef) {
        if (accepted.completed === 'succeeded' || fireAndForget) {
            return finish(ports, run, 'succeeded', { executorState: state, startedAt: at, finishedAt: at })
        }

        return markUncertain(ports, run, { ...accepted.state, dispatchedAt }, 'accepted')
    }

    if (accepted.completed === 'succeeded' || fireAndForget) {
        return finish(ports, run, 'succeeded', {
            externalRef: accepted.externalRef,
            executorState: state,
            startedAt: at,
            finishedAt: at
        })
    }

    return finish(ports, run, 'running', {
        externalRef: accepted.externalRef,
        executorState: state,
        startedAt: at,
        nextReconcileAt: new Date(at.getTime() + RECONCILE_FIRST_MS)
    })
}

async function handleFailure(
    ports: DispatchPorts,
    run: RunDetail,
    { attempt, limit }: { attempt: number; limit: number },
    error: unknown,
    dispatchedAt: string
): Promise<DispatchOutcome> {
    const at = ports.clock.now()

    // Anything Grant cannot classify may have reached the provider.
    if (!isFailure(error) || error.options.sentToProvider === 'unknown') {
        const status = isFailure(error) ? error.options.providerStatus : undefined
        const unexpectedStatus = isUnexpectedDispatchStatus(status) ? status : undefined
        return markUncertain(
            ports,
            run,
            { dispatchedAt, ...(unexpectedStatus !== undefined && { unexpectedStatus }) },
            isFailure(error) ? error.code : 'error'
        )
    }

    const retryAfterMs =
        error.code === 'rate_limited'
            ? error.options.retryAfterMs === undefined
                ? DEFAULT_RATE_LIMIT_WAIT_MS
                : error.options.retryAfterMs
            : error.options.sentToProvider === 'no' && error.options.retryable
              ? 1000 * 2 ** (attempt - 1)
              : undefined

    if (retryAfterMs !== undefined && attempt < limit) {
        const until =
            Number.isSafeInteger(retryAfterMs) && retryAfterMs >= 0
                ? retryDeadline(at.getTime() + retryAfterMs + RETRY_CLOCK_SKEW_MS)
                : undefined
        if (!until) {
            return finish(ports, run, 'dispatch_failed', {
                finishedAt: at,
                callbackTokenHash: null,
                callbackTokenExpiresAt: null,
                timeoutAt: null,
                nextReconcileAt: null,
                result: {
                    error: {
                        code: 'dispatch_retry_delay_invalid',
                        message:
                            'The provider requested an invalid retry delay. Check the provider before starting another run.'
                    }
                }
            })
        }
        // Certainly not dispatched: release the claim so the retried job may send it.
        const { dispatchedAt: _sent, correlationError: _lookup, ...previousState } = run.executorState ?? {}
        const released = await ports.runs.transition({
            id: run.id,
            from: ['queued'],
            to: 'queued',
            now: at,
            patch: {
                dispatchUncertain: false,
                executorState: { ...previousState, retryNotBeforeMs: until.getTime() },
                callbackTokenHash: null,
                callbackTokenExpiresAt: null,
                timeoutAt: null,
                nextReconcileAt: null
            },
            events: [{ type: 'dispatch_result', actor, payload: { retry: true, code: error.code } }]
        })

        return released
            ? { kind: 'retry', afterMs: until.getTime() - at.getTime(), until }
            : { kind: 'skipped', status: 'changed' }
    }

    return finish(ports, run, 'dispatch_failed', {
        finishedAt: at,
        result: failureResult(error),
        ...(error.options.sentToProvider === 'no' &&
            error.options.providerStatus === undefined && {
                callbackTokenHash: null,
                callbackTokenExpiresAt: null,
                timeoutAt: null,
                nextReconcileAt: null
            })
    })
}

async function finish(
    ports: DispatchPorts,
    run: RunDetail,
    to: 'running' | 'succeeded' | 'dispatch_failed',
    patch: Parameters<RunRepository['transition']>[0]['patch'],
    expectedVersion?: number
): Promise<DispatchOutcome> {
    const won = await ports.runs.transition({
        id: run.id,
        from: ['queued'],
        to,
        now: ports.clock.now(),
        expectedVersion,
        patch: { ...patch, dispatchUncertain: false },
        events: [
            {
                type: 'status_changed',
                fromStatus: 'queued',
                toStatus: to,
                actor,
                payload: patch?.result?.error ? { error: patch.result.error } : {}
            }
        ]
    })

    if (!won) {
        const current = await ports.runs.getRunDetail(run.id)

        // The workflow can report its result before the dispatch response arrives (D-09.21). The run's
        // status stays as reported, but where it ran is still worth keeping, for links, status and cancel.
        if (current && patch?.externalRef && !current.externalRef) {
            await attachExternalRef(ports, current, patch.externalRef, patch.executorState ?? undefined)
        }

        return expectedVersion === undefined
            ? { kind: 'skipped', status: current?.status ?? 'missing' }
            : skippedDispatch(current, expectedVersion)
    }

    return { kind: to }
}

/** Stores the provider's run on a run whose status already moved on, without touching that status. */
async function attachExternalRef(
    ports: DispatchPorts,
    run: RunDetail,
    externalRef: ExternalRunRef,
    executorState: Record<string, unknown> | undefined
): Promise<void> {
    await ports.runs.transition({
        id: run.id,
        from: [run.status],
        to: run.status,
        now: ports.clock.now(),
        patch: {
            externalRef,
            ...(executorState && { executorState: { ...run.executorState, ...executorState } })
        },
        events: [
            { type: 'dispatch_result', actor, payload: { externalRef: externalRef.id, afterResult: true } }
        ]
    })
}

async function markUncertain(
    ports: DispatchPorts,
    run: RunDetail,
    executorState: Record<string, unknown>,
    reason: string
): Promise<DispatchOutcome> {
    const now = ports.clock.now()
    const won = await ports.runs.transition({
        id: run.id,
        from: ['queued'],
        to: 'queued',
        now,
        patch: {
            dispatchUncertain: true,
            executorState,
            nextReconcileAt: new Date(now.getTime() + CORRELATION_INTERVAL_MS)
        },
        events: [{ type: 'dispatch_result', actor, payload: { uncertain: true, reason } }]
    })

    return won ? { kind: 'uncertain' } : { kind: 'skipped', status: 'changed' }
}

interface CorrelationError {
    code: string
    message: string
    hint?: string
}

export type ReconcileOutcome =
    | { kind: 'running' | 'dispatch_failed' }
    | { kind: 'pending'; nextAt: Date }
    | { kind: 'skipped'; status: string }

/** One reconciler pass over an uncertain dispatch: find its run, or give up after the window. */
export async function reconcileUncertainDispatch(
    ports: DispatchPorts,
    input: { runId: string; target: DispatchTarget }
): Promise<ReconcileOutcome> {
    const run = await ports.runs.getRunDetail(input.runId)

    if (run?.status !== 'queued' || !run.dispatchUncertain) {
        return { kind: 'skipped', status: run?.status ?? 'missing' }
    }

    const now = ports.clock.now()
    const dispatchedAt = new Date(String(run.executorState?.dispatchedAt ?? run.updatedAt.toISOString()))
    let found: ExternalRunRef | undefined
    let lookupError: CorrelationError | undefined

    try {
        found = await input.target.correlate?.(dispatchedAt)
    } catch (error) {
        // Keep looking until the window closes, but remember why the lookup failed: it is the likelier
        // explanation when nothing turns up (a missing permission, a repository left the installation).
        lookupError = isFailure(error)
            ? {
                  code: error.code,
                  message: error.message,
                  ...(error.options.hint !== undefined && { hint: error.options.hint })
              }
            : { code: 'error', message: error instanceof Error ? error.message : String(error) }
    }

    if (found) {
        const { correlationError: _resolved, ...state } = run.executorState ?? {}
        const outcome = await finish(ports, run, 'running', {
            externalRef: found,
            // The lookup errors on the way are history now (they stay in run_event).
            executorState: state,
            startedAt: now,
            nextReconcileAt: new Date(now.getTime() + RECONCILE_FIRST_MS)
        })

        return outcome.kind === 'running' ? { kind: 'running' } : { kind: 'skipped', status: 'changed' }
    }

    const lastError = lookupError ?? (run.executorState?.correlationError as CorrelationError | undefined)

    const deadline = dispatchedAt.getTime() + CORRELATION_WINDOW_MS
    if (now.getTime() >= deadline) {
        const unexpectedStatus = run.executorState?.unexpectedStatus
        const dispatchDiagnostic = isUnexpectedDispatchStatus(unexpectedStatus)
            ? isRedirectStatus(unexpectedStatus)
                ? `The provider redirected the dispatch (HTTP ${unexpectedStatus}).`
                : `The provider sent an unexpected dispatch response (HTTP ${unexpectedStatus}); Grant could not confirm whether it started a run.`
            : undefined
        const outcome = await finish(
            ports,
            run,
            'dispatch_failed',
            {
                finishedAt: now,
                result: {
                    error:
                        dispatchDiagnostic !== undefined
                            ? {
                                  code: 'correlation_timeout',
                                  message: lastError
                                      ? `${dispatchDiagnostic} Grant could not complete its run lookup: ${lastError.message}`
                                      : `${dispatchDiagnostic} Grant could not find the run within 2 minutes.`,
                                  hint: [
                                      'Check the configured API URL and look for the run at the provider before retrying.',
                                      lastError?.hint
                                  ]
                                      .filter(Boolean)
                                      .join(' ')
                              }
                            : lastError
                              ? {
                                    code: 'correlation_timeout',
                                    message: `Grant could not look for the run the provider started: ${lastError.message}`,
                                    hint:
                                        lastError.hint ??
                                        'Fix the connection, then check the provider for a run before running the action again.'
                                }
                              : {
                                    code: 'correlation_timeout',
                                    message:
                                        'Grant could not find the run the provider started within 2 minutes.',
                                    hint: 'Check the provider for a run, and that the workflow sets run-name as the action snippet shows. Run the action again only if nothing started.'
                                }
                }
            },
            run.version
        )

        return outcome.kind === 'dispatch_failed'
            ? { kind: 'dispatch_failed' }
            : { kind: 'skipped', status: 'changed' }
    }

    const completedAt = ports.clock.now()
    const nextAt = new Date(completedAt.getTime() + CORRELATION_INTERVAL_MS)

    const won = await ports.runs.transition({
        id: run.id,
        from: ['queued'],
        to: 'queued',
        now: completedAt,
        expectedVersion: run.version,
        patch: {
            nextReconcileAt: nextAt,
            ...(lookupError && { executorState: { ...run.executorState, correlationError: lookupError } })
        },
        events: lookupError
            ? [{ type: 'error', actor, payload: { during: 'correlation', ...lookupError } }]
            : []
    })

    return won ? { kind: 'pending', nextAt } : { kind: 'skipped', status: 'changed' }
}
