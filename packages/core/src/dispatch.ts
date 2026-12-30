// SPDX-License-Identifier: Apache-2.0
// Dispatch safety (.plan/09 §8.4, 10 §12.1). Dispatching is not idempotent at the provider, so a dispatch
// is retried only when the request certainly never left; when Grant cannot tell, the run is marked
// uncertain and the reconciler looks for it by correlation instead of dispatching again. Every time here
// is the database's (StoreClock): the store judges the run token's deadline by that clock.

import { type RunStatus, TERMINAL_RUN_STATUSES } from '@grantgate/config-model'
import { type Joined, said, says, type Words } from '@grantgate/words'
import { classOf } from './class-of.ts'
import { isPlainRefusal } from './plain-refusal.ts'
import type {
    DispatchEvidence,
    ExternalRunRef,
    RunDetail,
    RunRepository,
    RunResult,
    RunTokens,
    StoreClock,
    TimeWindow
} from './ports.ts'
import { storedText } from './redact.ts'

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
const MAX_ERROR_TEXT = 1000
/**
 * The waits between looks while nothing new is found (09 §9): at a running run's status, and for the run of an
 * uncertain dispatch once the correlation window has closed.
 */
export const STATUS_BACKOFF_MS = [30_000, 60_000, 120_000, 5 * 60_000] as const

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
    /** Of what Grant itself says in place of a connector. */
    words?: Words
    options: {
        retryable: boolean
        sentToProvider: 'no' | 'yes' | 'unknown'
        retryAfterMs?: number
        providerStatus?: number
        hint?: string
        /** Of `hint`: it says to look at the provider before anything is run again. */
        hintLooksFirst?: boolean
    }
}

/** The run's executor, bound to its request by the composition root. */
export interface DispatchTarget {
    /** `token` goes into grant_context; it is never logged. `claimedAt` is the database's time of the claim. */
    dispatch(token: string, claimedAt: Date): Promise<DispatchAccepted>
    correlate?(since: Date): Promise<ExternalRunRef | undefined>
    /**
     * What `correlate` needs to find the run, kept on the claim's `dispatch_attempt` event: the release and
     * the project may have moved on by the time of a lookup, and no later write of the run can drop it.
     * Never a secret.
     */
    lookup?: Record<string, unknown>
}

export interface DispatchPorts {
    runs: RunRepository
    tokens: RunTokens
    clock: StoreClock
}

/** What following up a dispatch needs: nothing is issued, so no tokens. */
export type ReconcilePorts = Pick<DispatchPorts, 'runs' | 'clock'>

export type DispatchOutcome =
    | { kind: 'running' | 'succeeded' | 'dispatch_failed' | 'uncertain' }
    /**
     * `until` is a database time, as the deadline stored on the run is. Queue the retry `afterMs` from now on
     * the queue's own clock.
     */
    | { kind: 'retry'; afterMs: number; until: Date }
    /** A redelivered job arrived before the retry already recorded on the run; both fields as for `retry`. */
    | { kind: 'waiting'; afterMs: number; until: Date }
    /**
     * The run is still queued as it was read, but `timeWindow` or `evidence` no longer holds, or the store
     * was too busy to write (D1 cannot tell, and throws): nothing was sent or written. Judge the run again.
     */
    | { kind: 'rejudge' }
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
    /** Take the claim only while the database's clock is inside the window the preflight judged. */
    timeWindow?: TimeWindow
    /** Take the claim only while what the preflight judged still holds. */
    evidence?: DispatchEvidence
    timeoutMs?: number
    fireAndForget?: boolean
    /**
     * Whether Grant is itself shutting this send down. A failure that then certainly never left is no attempt
     * of the run's: the claim is given back, however many there have been.
     */
    stopping?: () => boolean
}

/** The claims of a run that count against its attempts: not those given back because Grant was stopping. */
export function spentDispatchAttempts(events: readonly { type: string; payload?: unknown }[]): number {
    let spent = 0
    for (const { type, payload } of events) {
        if (type === 'dispatch_attempt') spent++
        else if (type === 'dispatch_result' && (payload as { stopped?: unknown } | null)?.stopped === true)
            spent--
    }
    return spent
}

const isFailure = (error: unknown): error is DispatchFailure =>
    typeof error === 'object' &&
    error !== null &&
    typeof (error as DispatchFailure).code === 'string' &&
    typeof (error as DispatchFailure).options?.sentToProvider === 'string'

/**
 * Whether a failed send may have started a run. A `yes` rules that out only with a status that is a plain
 * refusal to show for it, whoever made the failure.
 */
const mayHaveStarted = ({ options: { sentToProvider, providerStatus } }: DispatchFailure) =>
    sentToProvider === 'unknown' || (sentToProvider === 'yes' && !isPlainRefusal(providerStatus))

const unconfirmed = said('failure.claim_unconfirmed', {
    message: 'The database did not confirm that this run could be sent, so it was not sent.',
    hint: 'Check the database, then request the run again.'
})
/** A claim whose write was not answered: nothing was sent from it, so it is given back like any such failure. */
const UNCONFIRMED_CLAIM: DispatchFailure = {
    code: 'dispatch_claim_unconfirmed',
    message: unconfirmed.message,
    words: unconfirmed.words,
    options: { retryable: true, sentToProvider: 'no', hint: unconfirmed.hint }
}

const failureResult = (failure: DispatchFailure): RunResult => ({
    error: {
        code: failure.code,
        message: failure.message,
        ...(failure.options.hint !== undefined && { hint: failure.options.hint }),
        ...(failure.options.providerStatus !== undefined && {
            providerStatus: failure.options.providerStatus
        }),
        ...(failure.words && { words: failure.words })
    }
})

const actor = 'system'
/** What frees a run that is held for a send whose outcome is not known. */
const CANCEL_IF_NOT = 'If nothing started, cancel this run.'
const LOOK_BEFORE_ANOTHER = `Check at the provider whether anything started before you run the action again. ${CANCEL_IF_NOT}`
const isRedirectStatus = (status: unknown): status is number =>
    typeof status === 'number' && [301, 302, 303, 307, 308].includes(status)
/** A status that neither accepts a dispatch nor only says no: a 3xx, or a 4xx that is no plain refusal. */
const isUnexpectedDispatchStatus = (status: unknown): status is number =>
    typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 300 &&
    status < 500 &&
    !isPlainRefusal(status)

// Slack on a stored retry deadline, so that the provider's wait still holds when the clock that judges it is
// ahead of the one that set it (a database that failed over to a replica), or when it was counted from the
// claim's sample because the clock could not be read after a request shorter than this.
export const RETRY_CLOCK_SKEW_MS = 15_000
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

/** The database's time. Throws when it cannot be read or is no date. */
export async function readClock(ports: ReconcilePorts): Promise<Date> {
    const now = await ports.clock.now()
    if (!Number.isFinite(now.getTime()))
        throw new Error('The database clock returned no usable time. Check the database server clock.')
    return now
}

/**
 * The time to record what a provider call or lookup led to. `earlier`, the last good sample, stands in when
 * the clock cannot be read: throwing then would lose what the provider said. An earlier time is safe, as at
 * worst times are early by the length of the request, and the claim and version checks, not the clock,
 * prevent a second dispatch.
 */
export async function readClockOr(ports: ReconcilePorts, earlier: Date): Promise<Date> {
    try {
        return await readClock(ports)
    } catch {
        return earlier
    }
}

export async function dispatchRun(ports: DispatchPorts, input: DispatchInput): Promise<DispatchOutcome> {
    const {
        runId,
        target,
        attempt,
        maxAttempts = MAX_DISPATCH_RETRIES + 1,
        expectedVersion,
        timeWindow,
        evidence,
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
    const now = await readClock(ports)
    if (attempt > limit) {
        return finish(
            ports,
            run,
            'dispatch_failed',
            now,
            {
                finishedAt: now,
                result: {
                    error: {
                        code: 'dispatch_attempt_limit',
                        ...said('failure.attempt_limit', {
                            message:
                                'Dispatch ran out of attempts. Check the job failures before starting another run.'
                        })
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
                now,
                {
                    finishedAt: now,
                    result: {
                        error: {
                            code: 'dispatch_retry_deadline_invalid',
                            ...said('failure.retry_deadline_invalid', {
                                message:
                                    'The stored retry deadline is invalid. Check the run before starting another one.'
                            })
                        }
                    }
                },
                run.version
            )
        }
        if (until > now) return { kind: 'waiting', afterMs: until.getTime() - now.getTime(), until }
    }

    // The token is stored before the request leaves: the workflow may report back before the dispatch
    // response arrives (12 §9).
    const { token, hash } = await ports.tokens.issue()
    const dispatchedAt = now.toISOString()
    // Claims the dispatch: only the caller that still sees the version it read wins, and the run is marked
    // as possibly dispatched before the request leaves. A second worker (a job delivered twice, or retried
    // after its lease expired) then skips it, and if this worker dies mid-request the reconciler looks for
    // the run instead of anyone dispatching again.
    const claiming = ports.runs.transition({
        id: run.id,
        from: ['queued'],
        to: 'queued',
        now,
        expectedVersion: run.version,
        timeWindow,
        evidence,
        patch: {
            dispatchUncertain: true,
            executorState: { ...executorState, dispatchedAt },
            nextReconcileAt: new Date(now.getTime() + IN_FLIGHT_GRACE_MS),
            callbackTokenHash: hash,
            callbackTokenExpiresAt: new Date(now.getTime() + timeoutMs + TOKEN_GRACE_MS),
            timeoutAt: new Date(now.getTime() + timeoutMs)
        },
        events: [
            {
                type: 'dispatch_attempt',
                actor,
                payload: { attempt, ...(target.lookup && { lookup: target.lookup }) }
            }
        ]
    })
    let prepared: boolean

    try {
        prepared = await claiming
    } catch (error) {
        // The write may have landed with only its answer lost. This call has sent nothing and now will not, so
        // a claim that is its own, by the token's hash, is given back: nothing else would ever send the run.
        const current = await ports.runs.getRunDetail(run.id)
        if (current?.status !== 'queued' || current.callbackTokenHash !== hash) throw error

        const claim = { attempt, limit, stopping: input.stopping, version: current.version }
        return handleFailure(ports, run, claim, UNCONFIRMED_CLAIM, now)
    }

    if (!prepared) {
        const current = await ports.runs.getRunDetail(run.id)
        const unmoved =
            current?.status === 'queued' && !current.dispatchUncertain && current.version === run.version

        // Versions only go up, so an unmoved run lost its claim to the window or the evidence alone.
        return unmoved && (timeWindow || evidence)
            ? { kind: 'rejudge' }
            : skippedDispatch(current, expectedVersion)
    }

    let accepted: DispatchAccepted

    try {
        accepted = await target.dispatch(token, now)
    } catch (error) {
        return handleFailure(ports, run, { attempt, limit, stopping: input.stopping }, error, now)
    }

    const at = await readClockOr(ports, now)
    const state = accepted.state ?? null

    if (accepted.needsCorrelation || !accepted.externalRef) {
        if (accepted.completed === 'succeeded' || fireAndForget) {
            return finish(ports, run, 'succeeded', at, {
                executorState: state,
                startedAt: at,
                finishedAt: at
            })
        }

        return markUncertain(
            ports,
            run,
            at,
            { ...accepted.state, dispatchedAt, dispatchAccepted: true },
            'accepted'
        )
    }

    if (accepted.completed === 'succeeded' || fireAndForget) {
        return finish(ports, run, 'succeeded', at, {
            externalRef: accepted.externalRef,
            executorState: state,
            startedAt: at,
            finishedAt: at
        })
    }

    return finish(ports, run, 'running', at, {
        externalRef: accepted.externalRef,
        executorState: state,
        startedAt: at,
        nextReconcileAt: new Date(at.getTime() + RECONCILE_FIRST_MS)
    })
}

interface Claim {
    attempt: number
    limit: number
    stopping: DispatchInput['stopping']
    /** The version the run was read at, to write only over that: given where the claim was read back. */
    version?: number
}

async function handleFailure(
    ports: DispatchPorts,
    run: RunDetail,
    { attempt, limit, stopping, version }: Claim,
    error: unknown,
    claimedAt: Date
): Promise<DispatchOutcome> {
    const at = await readClockOr(ports, claimedAt)
    const dispatchedAt = claimedAt.toISOString()

    // Anything Grant cannot classify may have reached the provider.
    if (!isFailure(error) || mayHaveStarted(error)) {
        const status = isFailure(error) ? error.options.providerStatus : undefined
        const unexpectedStatus = isUnexpectedDispatchStatus(status) ? status : undefined
        return markUncertain(
            ports,
            run,
            at,
            { dispatchedAt, ...(unexpectedStatus !== undefined && { unexpectedStatus }) },
            isFailure(error) ? error.code : 'error',
            // The run is held until a search, a report, its time limit or a cancel ends it: what was said of
            // the send is kept where its history is read meanwhile.
            { ...saidOfDoubt(error), ...(status !== undefined && { providerStatus: status }) }
        )
    }

    const stopped = error.options.sentToProvider === 'no' && stopping?.() === true
    const askedMs =
        error.code === 'rate_limited'
            ? error.options.retryAfterMs === undefined
                ? DEFAULT_RATE_LIMIT_WAIT_MS
                : error.options.retryAfterMs
            : error.options.sentToProvider === 'no' && error.options.retryable
              ? 1000 * 2 ** (attempt - 1)
              : undefined
    // Not `??`: an invalid delay a provider asked for, `null` included, is still refused below.
    const retryAfterMs = askedMs === undefined && stopped ? 0 : askedMs

    if (retryAfterMs !== undefined && (stopped || attempt < limit)) {
        const until =
            Number.isSafeInteger(retryAfterMs) && retryAfterMs >= 0
                ? retryDeadline(at.getTime() + retryAfterMs + RETRY_CLOCK_SKEW_MS)
                : undefined
        if (!until) {
            return finish(ports, run, 'dispatch_failed', at, {
                finishedAt: at,
                callbackTokenHash: null,
                callbackTokenExpiresAt: null,
                timeoutAt: null,
                nextReconcileAt: null,
                result: {
                    error: {
                        code: 'dispatch_retry_delay_invalid',
                        ...said('failure.retry_delay_invalid', {
                            message:
                                'The provider requested an invalid retry delay. Check the provider before starting another run.'
                        })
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
            expectedVersion: version,
            patch: {
                dispatchUncertain: false,
                executorState: { ...previousState, retryNotBeforeMs: until.getTime() },
                callbackTokenHash: null,
                callbackTokenExpiresAt: null,
                timeoutAt: null,
                nextReconcileAt: null
            },
            events: [
                {
                    type: 'dispatch_result',
                    actor,
                    payload: { retry: true, code: error.code, ...(stopped && { stopped }) }
                }
            ]
        })

        return released
            ? { kind: 'retry', afterMs: until.getTime() - at.getTime(), until }
            : { kind: 'skipped', status: 'changed' }
    }

    const ended = {
        finishedAt: at,
        result: failureResult(error),
        // Never sent, whatever status came with that: nothing holds the run token, and the after_failure
        // rerun rule passes over a run that keeps none.
        ...(error.options.sentToProvider === 'no' && {
            callbackTokenHash: null,
            callbackTokenExpiresAt: null,
            timeoutAt: null,
            nextReconcileAt: null
        })
    }

    return finish(ports, run, 'dispatch_failed', at, ended, version)
}

async function finish(
    ports: ReconcilePorts,
    run: RunDetail,
    to: 'running' | 'succeeded' | 'dispatch_failed',
    at: Date,
    patch: Parameters<RunRepository['transition']>[0]['patch'],
    expectedVersion?: number
): Promise<DispatchOutcome> {
    const won = await ports.runs.transition({
        id: run.id,
        from: ['queued'],
        to,
        now: at,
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
        if (current && current.status !== 'queued' && patch?.externalRef && !current.externalRef) {
            await attachExternalRef(ports, current, at, patch.externalRef, patch.executorState ?? undefined)
        }

        return expectedVersion === undefined
            ? { kind: 'skipped', status: current?.status ?? 'missing' }
            : skippedDispatch(current, expectedVersion)
    }

    return { kind: to }
}

/** Stores the provider's run on a run whose status already moved on, without touching that status. */
async function attachExternalRef(
    ports: ReconcilePorts,
    run: RunDetail,
    at: Date,
    externalRef: ExternalRunRef,
    executorState: Record<string, unknown> | undefined
): Promise<void> {
    await ports.runs.transition({
        id: run.id,
        from: [run.status],
        to: run.status,
        now: at,
        patch: {
            externalRef,
            ...(executorState && { executorState: { ...run.executorState, ...executorState } })
        },
        events: [
            {
                type: 'dispatch_result',
                actor,
                // A report can also start a run before its dispatch answers: that is no result yet.
                payload: {
                    externalRef: externalRef.id,
                    ...((TERMINAL_RUN_STATUSES as readonly RunStatus[]).includes(run.status) && {
                        afterResult: true
                    })
                }
            }
        ]
    })
}

/** What was said of a send that leaves the run held, with what frees it. */
function saidOfDoubt(error: unknown): Omit<LookupError, 'words'> & { words?: Words | Joined } {
    const { words, ...of } = lookupError(error)
    // What is no connector's failure is worded as a lookup's, which a send is not.
    if (!isFailure(error)) {
        const unexpected = said('failure.send_unexpected', {
            message: 'Sending the run met an unexpected error.',
            hint: LOOK_BEFORE_ANOTHER
        })

        return { ...of, ...unexpected, hintLooksFirst: true }
    }
    // A hint that does not look first may be about a refusal, which this is not known to be.
    if (!of.hintLooksFirst || !of.hint) {
        // Grant's own sentence in the connector's place keeps its Thai: one saying then holds both.
        const look =
            words?.id === 'failure.withheld_message'
                ? said('failure.withheld_message_look', { message: of.message, hint: LOOK_BEFORE_ANOTHER })
                : said('failure.look_before_another', { hint: LOOK_BEFORE_ANOTHER })

        return { ...of, ...look, hintLooksFirst: true }
    }

    return { ...of, ...heldToo(words, of.message, of.hint), hintLooksFirst: true }
}

/**
 * A hint with what frees the run added to it, and what then names both: Grant's own saying has an id for the
 * two together, and a connector's hint is quoted before Grant's addition.
 */
function heldToo(words: Words | undefined, message: string, theirs: string) {
    const both = `${theirs} ${CANCEL_IF_NOT}`
    if (words?.id === 'failure.withheld') return said('failure.withheld_held', { message, hint: both })
    if (words?.id === 'failure.withheld_hint') return said('failure.withheld_hint_held', { hint: both })

    return joinedError(
        [{ message, words }],
        [{ hint: theirs }, said('failure.cancel_if_not', { hint: CANCEL_IF_NOT })]
    )
}

async function markUncertain(
    ports: DispatchPorts,
    run: RunDetail,
    at: Date,
    executorState: Record<string, unknown>,
    reason: string,
    said?: ReturnType<typeof saidOfDoubt> & { providerStatus?: number }
): Promise<DispatchOutcome> {
    const won = await ports.runs.transition({
        id: run.id,
        from: ['queued'],
        to: 'queued',
        now: at,
        patch: {
            dispatchUncertain: true,
            executorState,
            nextReconcileAt: new Date(at.getTime() + CORRELATION_INTERVAL_MS)
        },
        events: [
            { type: 'dispatch_result', actor, payload: { uncertain: true, reason } },
            ...(said ? [{ type: 'error' as const, actor, payload: { during: 'dispatch', ...said } }] : [])
        ]
    })

    return won ? { kind: 'uncertain' } : { kind: 'skipped', status: 'changed' }
}

/** What a failed call to a provider said, as it is kept on the run. */
export interface LookupError {
    code: string
    message: string
    hint?: string
    /** Of `hint`: it says to look at the provider before anything is run again. */
    hintLooksFirst?: boolean
    /** Of what is not a connector's failure: its class, which unlike its message is safe to keep. */
    errorName?: string
    words?: Words
}

export function lookupError(error: unknown): LookupError {
    // Not a connector's words: it may quote what a proxy or a library was given.
    if (!isFailure(error)) {
        return {
            code: 'error',
            errorName: classOf(error),
            ...said('failure.lookup_unexpected', {
                message: 'The lookup met an unexpected error.',
                hint: 'If the lookup fails this way again, report it to whoever runs Grant, with the run number.'
            })
        }
    }

    const { hint, hintLooksFirst } = error.options
    const message = storedText(error.message, MAX_ERROR_TEXT)

    return {
        code: error.code,
        message,
        ...(hint !== undefined && { hint: storedText(hint, MAX_ERROR_TEXT) }),
        ...(hintLooksFirst === true && { hintLooksFirst }),
        // Its Thai would say in full what was cut or hidden here.
        ...(error.words && message === error.message && { words: error.words })
    }
}

export type ReconcileOutcome =
    | { kind: 'running' | 'succeeded' | 'dispatch_failed' }
    /**
     * The last search found no run, and nothing is written. `failed` and `error` say why it could not answer,
     * when it could not.
     */
    | { kind: 'unfound'; failed?: LookupError; error?: unknown }
    /** `nextAt` is a database time. Queue the next pass `afterMs` from now on the queue's own clock. */
    | { kind: 'pending'; afterMs: number; nextAt: Date }
    | { kind: 'skipped'; status: string }

/** A sentence of a run's error: with its id where it is Grant's own. */
export interface Sentence {
    message?: string | undefined
    hint?: string | undefined
    words?: Words | undefined
}

/**
 * The sentences as one message and one hint, naming each: by its id, or as its English where it has none. A
 * string with no id at all has no list, as its English says all there is.
 */
export function joinedError(messages: Sentence[], hints: Sentence[]) {
    const named = (field: 'message' | 'hint', sentences: Sentence[]) => {
        const parts = sentences.map((each) =>
            says(each.words, field) ? (each.words as Words) : { english: each[field] as string }
        )

        return parts.some((part) => 'id' in part) ? parts : undefined
    }
    const message = named('message', messages)
    const hint = named('hint', hints)

    return {
        message: messages.map((each) => each.message).join(' '),
        hint: hints.map((each) => each.hint).join(' '),
        ...((message || hint) && { words: { ...(message && { message }), ...(hint && { hint }) } })
    }
}

/** What the answer to a dispatch gave away, when it was a status that neither accepts nor plainly refuses. */
export function dispatchDiagnostic(run: RunDetail) {
    const status = run.executorState?.unexpectedStatus
    if (!isUnexpectedDispatchStatus(status)) return undefined

    const params = { status }
    const unconfirmed = `(HTTP ${status}); Grant could not confirm whether it started a run.`
    if (isRedirectStatus(status)) {
        return said('failure.diagnostic_redirected', {
            params,
            message: `The provider redirected the dispatch ${unconfirmed}`
        })
    }
    if (status < 400) {
        return said('failure.diagnostic_unexpected', {
            params,
            message: `The provider sent an unexpected dispatch response ${unconfirmed}`
        })
    }

    return said('failure.diagnostic_error', {
        params,
        message: `The provider answered the dispatch with an error that does not rule out a run ${unconfirmed}`
    })
}

/** Whether a dispatch was answered with a 3xx, for which the address it was sent to is what to check. */
export function wasMisaddressed(run: RunDetail): boolean {
    const status = run.executorState?.unexpectedStatus

    return isUnexpectedDispatchStatus(status) && status < 400
}

/** Whether the provider accepted the run's dispatch without saying which run it started. */
export const wasAccepted = (run: RunDetail) => run.executorState?.dispatchAccepted === true

/**
 * One reconciler pass over an uncertain dispatch: find its run, or give up once a search made after the
 * window has found none, where nothing had confirmed the dispatch. A dispatch the provider accepted did
 * start a run, so a search that finds none has only not found it. Such a run, one whose search failed, and
 * one whose executor has no search stay uncertain, with their locks, until a report or their time limit,
 * which `reconcileRun` enforces.
 */
export async function reconcileUncertainDispatch(
    ports: ReconcilePorts,
    input: {
        runId: string
        /** Without `correlate`, the executor cannot look for a run it may have started. */
        target: Pick<DispatchTarget, 'correlate'>
        /** True once Grant is stopping: a lookup cut short by that is no verdict. */
        abandoned?(): boolean
        /** The action's result mode is `fire_and_forget`: that the run started is all there is to learn. */
        fireAndForget?: boolean
        /** The search made at the run's time limit: it records a run it finds, and nothing else. */
        lastSearch?: boolean
    }
): Promise<ReconcileOutcome> {
    const run = await ports.runs.getRunDetail(input.runId)

    if (run?.status !== 'queued' || !run.dispatchUncertain) {
        return { kind: 'skipped', status: run?.status ?? 'missing' }
    }

    const now = await readClock(ports)
    const dispatchedAt = new Date(String(run.executorState?.dispatchedAt ?? run.updatedAt.toISOString()))
    let found: ExternalRunRef | undefined
    let failed: LookupError | undefined
    /** The failure says that another try would not help. */
    let lasting = false
    let thrown: unknown

    try {
        found = await input.target.correlate?.(dispatchedAt)
    } catch (error) {
        if (input.abandoned?.()) return { kind: 'skipped', status: 'stopped' }
        thrown = error
        failed = lookupError(error)
        lasting = isFailure(error) && !error.options.retryable
    }
    const at = await readClockOr(ports, now)
    const { correlationError, lateLookups, ...state } = run.executorState ?? {}

    if (found) {
        // As dispatchRun records an acceptance that named its run.
        const to = input.fireAndForget ? 'succeeded' : 'running'
        // Held to the version read, so that the state a write made meanwhile left, such as a late record of
        // the acceptance, is not written over: the next pass finds the run again, and records it then.
        const outcome = await finish(
            ports,
            run,
            to,
            at,
            {
                externalRef: found,
                // The lookup errors on the way are history now (they stay in run_event).
                executorState: state,
                // It started when it was sent, not when this search came upon it.
                startedAt: dispatchedAt,
                ...(to === 'succeeded'
                    ? { finishedAt: now, nextReconcileAt: null }
                    : { nextReconcileAt: new Date(now.getTime() + RECONCILE_FIRST_MS) })
            },
            run.version
        )

        return outcome.kind === to ? { kind: to } : { kind: 'skipped', status: 'changed' }
    }

    if (input.lastSearch) return { kind: 'unfound', ...(failed && { failed, error: thrown }) }

    const closed = now.getTime() >= dispatchedAt.getTime() + CORRELATION_WINDOW_MS

    if (closed && !failed && input.target.correlate && !wasAccepted(run)) {
        const diagnostic = dispatchDiagnostic(run)
        const outcome = await finish(
            ports,
            run,
            'dispatch_failed',
            at,
            {
                finishedAt: now,
                result: {
                    error: {
                        // The code under which a result the workflow reports later is still taken.
                        code: 'correlation_timeout',
                        ...joinedError(
                            diagnostic
                                ? [
                                      diagnostic,
                                      said('failure.searched_none', {
                                          message: 'Grant searched for the run and found none.'
                                      })
                                  ]
                                : [
                                      said('failure.unknown_searched', {
                                          message:
                                              'Grant does not know whether the provider started a run: Grant searched for one and found none.'
                                      })
                                  ],
                            [
                                wasMisaddressed(run)
                                    ? said('failure.check_url_search', {
                                          hint: 'Check the configured API URL and look for the run at the provider before retrying.'
                                      })
                                    : said('failure.check_run_name', {
                                          hint: 'Check the provider for a run, and that the workflow’s run-name holds grant:<run id>. Run the action again only if nothing started.'
                                      })
                            ]
                        )
                    }
                }
            },
            run.version
        )

        return outcome.kind === 'dispatch_failed'
            ? { kind: 'dispatch_failed' }
            : { kind: 'skipped', status: 'changed' }
    }

    const longest = STATUS_BACKOFF_MS[3]
    const limit = run.timeoutAt?.getTime() ?? at.getTime() + longest
    // Past the window the searches thin out as looks at a status do, and at once where one would not help.
    const late = Number.isSafeInteger(lateLookups) ? (lateLookups as number) : 0
    const backoff = lasting ? longest : (STATUS_BACKOFF_MS[Math.min(late, 3)] as number)
    const step = closed ? backoff : CORRELATION_INTERVAL_MS
    // With nothing to search, only a report or the time limit is waited for.
    const nextAt = new Date(input.target.correlate ? Math.min(at.getTime() + step, limit) : limit)
    const before = correlationError as LookupError | undefined
    // Once for each reason, not for each pass that meets it.
    const news = failed && (failed.code !== before?.code || failed.message !== before.message)

    const won = await ports.runs.transition({
        id: run.id,
        from: ['queued'],
        to: 'queued',
        now: at,
        expectedVersion: run.version,
        patch: {
            nextReconcileAt: nextAt,
            executorState: {
                ...state,
                ...(failed && { correlationError: failed }),
                ...(closed && { lateLookups: late + 1 })
            }
        },
        events: news ? [{ type: 'error', actor, payload: { during: 'correlation', ...failed } }] : []
    })

    return won
        ? { kind: 'pending', afterMs: Math.max(0, nextAt.getTime() - at.getTime()), nextAt }
        : { kind: 'skipped', status: 'changed' }
}
