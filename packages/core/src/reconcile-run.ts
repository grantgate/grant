// SPDX-License-Identifier: Apache-2.0
// What the reconciler does with one run (.plan/09 §9, 10 §12.1): ends it at its time limit, looks for the run
// of an uncertain dispatch, and follows a running run's status at its provider. Every write is bound to the
// version read, so a callback's result or a person's cancellation made at the same moment wins or loses whole.
// Of a finished run only one thing is written, without that bond: where it ran, when a search finds it after
// its result or cancellation. A run that ends here leaves the statuses that hold a lock in that same write.
// Every time is the database's.

import type { ResultMode } from '@grantgate/config-model'
import { said } from '@grantgate/words'
import {
    type DispatchTarget,
    dispatchDiagnostic,
    joinedError,
    type LookupError,
    lookupError,
    type ReconcilePorts,
    readClock,
    readClockOr,
    reconcileUncertainDispatch,
    type Sentence,
    STATUS_BACKOFF_MS,
    wasAccepted,
    wasMisaddressed
} from './dispatch.ts'
import type { ExternalRunRef, NewRunEvent, RunDetail, RunLink } from './ports.ts'
import { storedText } from './redact.ts'

const LONGEST_WAIT_MS = 5 * 60_000
/** A provider's longer wait is cut to this: the run is not forgotten on its word. */
const LONGEST_ASKED_WAIT_MS = 60 * 60_000
/** Further looks a run past its time limit is given while what fails may pass in a moment. */
export const LIMIT_RETRIES = 2
const LIMIT_RETRY_MS = 30_000
/**
 * The longest a provider's asked wait puts such a look off. Both looks then fit well inside the hour for which
 * the run token outlives the time limit.
 */
const LIMIT_LONGEST_WAIT_MS = 15 * 60_000

/** What the provider says of a run: the connector SDK's StatusReport, read structurally. */
export interface ProviderStatus {
    status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled'
    providerStatus: string
    note?: string
    links?: readonly RunLink[]
    /** When the provider says the run finished. */
    finishedAt?: Date
}

export interface ReconcileTarget {
    /**
     * Absent when the executor cannot look for a run it may have started: an uncertain dispatch then has
     * only its report and its time limit.
     */
    correlate?: DispatchTarget['correlate']
    /** Absent when the executor has no status to ask: the run then has only its time limit. */
    status?(ref: ExternalRunRef, state: Record<string, unknown> | undefined): Promise<ProviderStatus>
}

export interface ReconcileRunInput {
    runId: string
    target: ReconcileTarget
    /** The action's result mode: it says what the provider's word settles. */
    resultMode: ResultMode
    /** True once Grant is stopping: a look cut short by that is no verdict. */
    abandoned?(): boolean
}

export type ReconcileRunOutcome =
    /** The run is settled. */
    | { kind: 'succeeded' | 'failed' | 'cancelled' | 'timed_out' | 'dispatch_failed' }
    /** The run of an uncertain dispatch was found. */
    | { kind: 'running' }
    /**
     * Look again `afterMs` from now: the run of an uncertain dispatch is still looked for, or a run at its
     * time limit is given another try.
     */
    | { kind: 'pending'; afterMs: number }
    /** Still running: the time of its next look is recorded on it. */
    | { kind: 'checked' }
    /** Not the reconciler's, or written since it was read: the next scan sees how it stands. */
    | { kind: 'skipped'; status: string }

/** What is kept on the run of the looks at its status. */
interface StatusCheck {
    providerStatus?: string
    /** Looks in a row that found nothing new, which spaces them out. */
    unchanged: number
    error?: LookupError
}

interface Look {
    said?: ProviderStatus
    failed?: LookupError
    /** Of `failed`: it may pass in a moment. */
    passing?: boolean
    /** How long the provider asked to be left alone. */
    waitMs?: number
    /** Of an uncertain dispatch: its executor has no way to look for the run. */
    unsearchable?: boolean
    /** A person is to say that the run is done. */
    byHand?: boolean
}

/** The wait a failed call asked for, or none when what it said is no wait. */
function askedWait(error: unknown): number {
    const asked = (error as { options?: { retryAfterMs?: unknown } } | null)?.options?.retryAfterMs

    return Number.isSafeInteger(asked) && (asked as number) > 0
        ? Math.min(asked as number, LONGEST_ASKED_WAIT_MS)
        : 0
}

/** Whether a failure may be over in a moment: any that does not say otherwise. */
const mayPass = (error: unknown) =>
    (error as { options?: { retryable?: unknown } } | null)?.options?.retryable !== false

const retriesOf = (run: RunDetail) => {
    const made = run.executorState?.limitRetries
    return Number.isSafeInteger(made) ? (made as number) : 0
}

type Final = ProviderStatus & { status: 'succeeded' | 'failed' | 'cancelled' }

const actor = 'system'

/**
 * Whether the provider's word ends the run. Under `callback` the workflow reports its own result: a failure
 * or cancellation at the provider says that none is coming, but a success does not say what it would have
 * been.
 */
const settles = (mode: ResultMode, said: ProviderStatus): said is Final =>
    said.status === 'failed' ||
    said.status === 'cancelled' ||
    (said.status === 'succeeded' && mode === 'provider_status')

/** A report as it may be kept: its texts cut and cleaned, and only web links. */
function kept({ status, providerStatus, note, links, finishedAt }: ProviderStatus): ProviderStatus {
    const web = links
        ?.filter(({ url }) => /^https?:\/\//i.test(url))
        .slice(0, 10)
        .map(({ label, url }) => ({ label: storedText(label, 100), url: storedText(url, 2000) }))

    return {
        status,
        providerStatus: storedText(providerStatus, 200),
        ...(note && { note: storedText(note, 4000) }),
        ...(web?.length && { links: web }),
        ...(finishedAt && { finishedAt })
    }
}

function checkOf(run: RunDetail): StatusCheck {
    const stored = run.executorState?.statusCheck as Partial<StatusCheck> | undefined

    return {
        ...stored,
        unchanged: Number.isSafeInteger(stored?.unchanged) ? (stored?.unchanged as number) : -1
    }
}

/** A run does not end before it started or was last written, whatever the clock says now. */
const notBefore = (at: Date, run: RunDetail) =>
    new Date(Math.max(at.getTime(), run.updatedAt.getTime(), run.startedAt?.getTime() ?? 0))

export async function reconcileRun(
    ports: ReconcilePorts,
    input: ReconcileRunInput
): Promise<ReconcileRunOutcome> {
    const run = await ports.runs.getRunDetail(input.runId)
    const unconfirmed = run?.status === 'queued' && run.dispatchUncertain

    if (!run || (!unconfirmed && run.status !== 'running')) {
        return { kind: 'skipped', status: run?.status ?? 'missing' }
    }

    const now = await readClock(ports)

    if (!unconfirmed) return checkRunning(ports, run, input, now)
    // Past its time limit a run is searched for once more, as a running run is asked first.
    const last = run.timeoutAt != null && run.timeoutAt <= now
    const outcome = await reconcileUncertainDispatch(ports, {
        ...input,
        fireAndForget: input.resultMode === 'fire_and_forget',
        lastSearch: last
    })

    if (outcome.kind === 'unfound') {
        const at = await readClockOr(ports, now)
        const { failed, error } = outcome
        if (failed && mayPass(error) && retriesOf(run) < LIMIT_RETRIES)
            return lookOnceMore(ports, run, at, failed, askedWait(error))

        return timeOut(ports, run, at, { failed, unsearchable: !input.target.correlate })
    }
    // Found at its limit: it is now a running run, so its status is asked before it ends.
    if (last && outcome.kind === 'running') return reconcileRun(ports, input)

    return outcome.kind === 'pending' ? { kind: 'pending', afterMs: outcome.afterMs } : outcome
}

/**
 * One more look at a run past its time limit: in a moment, or once the wait its provider asked for is over, so
 * that a rate limit does not use the looks up. Why the run is held is recorded on it, once for each reason.
 */
async function lookOnceMore(
    ports: ReconcilePorts,
    run: RunDetail,
    at: Date,
    failed: LookupError,
    asked: number
): Promise<ReconcileRunOutcome> {
    const afterMs = Math.min(Math.max(asked, LIMIT_RETRY_MS), LIMIT_LONGEST_WAIT_MS)
    // Kept where the looks before the limit keep it: for a search, or for a status.
    const searching = run.status === 'queued'
    const state = run.executorState ?? {}
    const before = searching ? (state.correlationError as LookupError | undefined) : checkOf(run).error
    const news = failed.code !== before?.code || failed.message !== before.message
    const won = await ports.runs.transition({
        id: run.id,
        from: [run.status],
        to: run.status,
        now: at,
        expectedVersion: run.version,
        patch: {
            nextReconcileAt: new Date(at.getTime() + afterMs),
            executorState: {
                ...state,
                limitRetries: retriesOf(run) + 1,
                ...(searching
                    ? { correlationError: failed }
                    : { statusCheck: { ...(state.statusCheck as object | undefined), error: failed } })
            }
        },
        events: news
            ? [{ type: 'error', actor, payload: { during: searching ? 'correlation' : 'status', ...failed } }]
            : []
    })

    return won ? { kind: 'pending', afterMs } : { kind: 'skipped', status: 'changed' }
}

async function checkRunning(
    ports: ReconcilePorts,
    run: RunDetail,
    { target, resultMode, abandoned }: ReconcileRunInput,
    now: Date
): Promise<ReconcileRunOutcome> {
    // A person decides a manual run, so the provider is not asked.
    const followed = resultMode === 'provider_status' || resultMode === 'callback'
    const ref = followed && target.status ? run.externalRef : null
    const look: Look = { byHand: resultMode === 'manual' }

    if (ref) {
        try {
            const said = await target.status?.(ref, run.executorState ?? undefined)
            look.said = said && kept(said)
        } catch (error) {
            if (abandoned?.()) return { kind: 'skipped', status: 'stopped' }
            look.failed = lookupError(error)
            look.passing = mayPass(error)
            look.waitMs = askedWait(error)
        }
    }

    const at = await readClockOr(ports, now)

    // The provider is asked first: what it says of a run that ended is kept, however late it is read.
    if (look.said && settles(resultMode, look.said)) return settle(ports, run, look.said, at)
    if (run.timeoutAt && run.timeoutAt <= now) {
        // A moment's outage at the very end must not decide the run.
        if (look.failed && look.passing && retriesOf(run) < LIMIT_RETRIES)
            return lookOnceMore(ports, run, at, look.failed, look.waitMs ?? 0)
        return timeOut(ports, run, at, look)
    }

    return lookLater(ports, run, ref !== null, look, at)
}

async function settle(
    ports: ReconcilePorts,
    run: RunDetail,
    { status, providerStatus, note, links, finishedAt: said }: Final,
    at: Date
): Promise<ReconcileRunOutcome> {
    const now = notBefore(at, run)
    // The provider's time where it can be the run's, between its start and now; else when Grant noticed.
    const finishedAt =
        said instanceof Date && run.startedAt && said >= run.startedAt && said <= at ? said : now
    const won = await ports.runs.transition({
        id: run.id,
        from: ['running'],
        to: status,
        now,
        expectedVersion: run.version,
        patch: {
            dispatchUncertain: false,
            finishedAt,
            nextReconcileAt: null,
            result: {
                conclusion: status,
                providerStatus,
                ...(note && { note }),
                ...(links && { links: [...links] })
            }
        },
        events: [
            {
                type: 'status_changed',
                fromStatus: 'running',
                toStatus: status,
                actor,
                payload: { providerStatus, ...(status === 'cancelled' && { cancelReason: 'provider' }) }
            }
        ]
    })

    return won ? { kind: status } : { kind: 'skipped', status: 'changed' }
}

/** Grant's own advice to look first, then the lookup's hint: only the hint where it gives that advice. */
function lookFirst(own: Sentence, theirs: LookupError | undefined): Sentence[] {
    const hint = theirs?.hint ? [{ hint: theirs.hint, words: theirs.words }] : []

    return hint.length && theirs?.hintLooksFirst ? hint : [own, ...hint]
}

/** A sentence that leads into what a lookup said, which keeps its own id or is quoted. */
const searchFailed = (lost: LookupError): Sentence[] => [
    said('failure.search_failed_as', { message: 'Its last search for the run failed:' }),
    lost
]

const statusUnread = (lost: LookupError): Sentence[] => [
    said('failure.status_unread_as', {
        message: 'This run passed its time limit, and Grant could not read its status:'
    }),
    lost
]

/** What an uncertain dispatch past its time limit is told: nothing says that it did not start. */
function unknownStart(run: RunDetail, { failed: lost, unsearchable }: Look) {
    const diagnostic = dispatchDiagnostic(run)
    const searched = lost
        ? searchFailed(lost)
        : unsearchable
          ? [said('failure.unsearchable', { message: 'Its executor has no way to look for it.' })]
          : []
    const accepted = wasAccepted(run)
    // A diagnostic has said already what is not known.
    const unknown = diagnostic
        ? said('failure.time_passed', { message: 'Its time limit has passed.' })
        : said('failure.unknown_expired', {
              message: 'Grant does not know whether this run was started, and its time limit has passed.'
          })
    const lostRun = accepted
        ? said('failure.accepted_expired', {
              message:
                  'The provider accepted this dispatch, but Grant could not find the run it started, and its time limit has passed.'
          })
        : unknown
    const misaddressed = wasMisaddressed(run)
        ? [said('failure.check_url', { hint: 'Check the configured API URL.' })]
        : []
    const named =
        accepted && !unsearchable && !lost?.hint?.includes('grant:<run id>')
            ? [
                  said('failure.put_run_name', {
                      hint: 'Put grant:<run id> in the workflow’s run-name, so that Grant can find later runs.'
                  })
              ]
            : []
    const look = said('failure.check_for_run', {
        hint: 'Check the provider for a run before running the action again.'
    })

    return {
        code: 'run_timed_out',
        ...joinedError(
            [...(diagnostic ? [diagnostic] : []), lostRun, ...searched],
            [...misaddressed, ...lookFirst(look, lost), ...named]
        )
    }
}

/** What a run past its time limit is told, by what Grant last learned of it. */
function timeoutError(run: RunDetail, look: Look) {
    const { said: heard, failed } = look
    const code = 'run_timed_out'
    const error = failed ?? checkOf(run).error

    if (run.status === 'queued') return unknownStart(run, look)

    // Nothing else was to tell of it, and there may be no provider where it could be working.
    if (look.byHand) {
        return {
            code,
            ...said('failure.unmarked', {
                message: 'Nobody marked this run as done within its time limit, so Grant ended it.',
                hint: 'Check whether the work was done, or is still under way, before running the action again.'
            })
        }
    }

    if (heard?.status === 'succeeded') {
        return {
            code,
            // The provider's own word for it is kept beside this, in `result.providerStatus`.
            ...said('failure.result_missing', {
                message:
                    'The provider reports that this run succeeded, but its result did not reach Grant within the time limit.',
                hint: 'Check the run at the provider. If the workflow is meant to report its result, check that step.'
            })
        }
    }

    if (!heard && error) {
        const own = said('failure.check_run', {
            hint: 'Check the run at the provider before running the action again.'
        })

        return { code, ...joinedError(statusUnread(error), lookFirst(own, error)) }
    }

    return {
        code,
        ...said('failure.unfinished', {
            message:
                'This run did not finish within its time limit, so Grant ended it. It may still be working.',
            hint: 'Check it where it was started before running the action again.'
        })
    }
}

/**
 * The run token is left in place, so a result the workflow reports while it is still valid replaces the
 * timeout (D-10.6).
 */
async function timeOut(
    ports: ReconcilePorts,
    run: RunDetail,
    at: Date,
    look: Look
): Promise<ReconcileRunOutcome> {
    const finishedAt = notBefore(at, run)
    const error = timeoutError(run, look)
    const providerStatus = look.said?.providerStatus ?? checkOf(run).providerStatus
    const won = await ports.runs.transition({
        id: run.id,
        from: [run.status],
        to: 'timed_out',
        now: finishedAt,
        expectedVersion: run.version,
        patch: {
            dispatchUncertain: false,
            finishedAt,
            nextReconcileAt: null,
            result: { error, ...(providerStatus && { providerStatus }) }
        },
        events: [
            {
                type: 'status_changed',
                fromStatus: run.status,
                toStatus: 'timed_out',
                actor,
                payload: { error }
            }
        ]
    })

    return won ? { kind: 'timed_out' } : { kind: 'skipped', status: 'changed' }
}

/** Nothing ended it: record what is new, and when to look again. */
async function lookLater(
    ports: ReconcilePorts,
    run: RunDetail,
    asked: boolean,
    { said, failed, waitMs = 0 }: Look,
    at: Date
): Promise<ReconcileRunOutcome> {
    const last = checkOf(run)
    const changed = said !== undefined && said.providerStatus !== last.providerStatus
    const unchanged = changed ? 0 : last.unchanged + 1
    const backoff = STATUS_BACKOFF_MS[Math.min(unchanged, STATUS_BACKOFF_MS.length - 1)] as number
    let next = new Date(at.getTime() + (asked ? Math.max(backoff, waitMs) : LONGEST_WAIT_MS))
    // Its time limit is looked at when it comes; a run with nothing to ask waits for only that.
    if (run.timeoutAt && (!asked || run.timeoutAt < next)) next = run.timeoutAt

    const events: NewRunEvent[] = []
    if (changed) {
        const { providerStatus, note } = said
        events.push({ type: 'provider_update', actor, payload: { providerStatus, ...(note && { note }) } })
    }
    // Once for each reason, not for each look that meets it.
    if (failed && failed.message !== last.error?.message) {
        events.push({ type: 'error', actor, payload: { during: 'status', ...failed } })
    }

    const providerStatus = said?.providerStatus ?? last.providerStatus
    const statusCheck: StatusCheck = {
        unchanged,
        ...(providerStatus !== undefined && { providerStatus }),
        ...(failed && { error: failed })
    }
    const won = await ports.runs.transition({
        id: run.id,
        from: ['running'],
        to: 'running',
        now: at,
        expectedVersion: run.version,
        patch: { nextReconcileAt: next, executorState: { ...run.executorState, statusCheck } },
        events,
        // Heard from again: what says the run has gone quiet goes by this.
        ...(last.error && !failed && { shown: true })
    })

    return won ? { kind: 'checked' } : { kind: 'skipped', status: 'changed' }
}
