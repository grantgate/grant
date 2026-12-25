// SPDX-License-Identifier: Apache-2.0
// Results reported by the workflow itself with its run token (.plan/09 §7.5, 12 §9). The token is the
// only credential: it is checked against the stored hash in constant time, and it works for this one run
// only, until it expires.

import type { ResultMode, RunStatus } from '@grantgate/config-model'
import type { NewJob, RunDetail, RunLink, RunTokens, StoreClock } from './ports.ts'
import { redactSecrets } from './redact.ts'
import { isPlainLink } from './release-changes.ts'

/** Statuses a workflow may report with `finish`. */
export const CALLBACK_STATUSES = ['succeeded', 'failed', 'cancelled'] as const
export type CallbackStatus = (typeof CALLBACK_STATUSES)[number]

/** The code of the timeline event that says a workflow and its provider disagree about a run. */
export const CALLBACK_MISMATCH = 'CALLBACK_MISMATCH'

/** `events` still works this long after the run finished, for logs that arrive late (12 §9). */
export const EVENTS_GRACE_MS = 15 * 60_000

/**
 * Text every supported database stores in JSON as sent. PostgreSQL's JSONB refuses NUL and unpaired
 * surrogates, so the adapters refuse them too; validate at the edge to name the field to fix.
 */
export const isStorableText = (value: string): boolean =>
    !value.includes('\u0000') && !/[\uD800-\uDFFF]/u.test(value)

/**
 * The result code of a run a person cancelled while Grant did not know whether it was sent: it may have been
 * working then, and may still report.
 */
export const CANCELLED_UNCONFIRMED = 'cancelled_unconfirmed'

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
    /** Absent for the run's own token. */
    by?: ReportedBy
}

/**
 * Who reported, when not the holder of the run's token. A store writes `system:<source>` as the actor, and
 * keeps the rest in the event's payload.
 */
export interface ReportedBy {
    /** The older release route (.plan/15 §7.4): an organization's shared secret was checked. */
    source: 'legacy_shim'
    /** Tells one report from another: the same report sent again has the same. */
    report: string
    /** An event of this report from this time on is this report: `appendCallbackEvent` adds no other. */
    takenSince: Date
    status: CallbackStatus
    title?: string
    /** Who the caller says asked for the deploy. */
    requestedBy?: string
    /**
     * Queued, in the same write, where the report is noted on a run that has ended: a note changes nothing that
     * the scan of the run cards sees.
     */
    redraw?: NewJob
}

/** What a report said of how a run went. It is kept as one note, the title first. */
export interface ReportedWords {
    title?: string
    note?: string
}

export const joinReportedWords = ({ title, note }: ReportedWords) => [title, note].filter(Boolean).join('\n')

/** The words of a note that `joinReportedWords` made, told apart by its title. */
export function splitReportedWords(title: string | undefined, kept: string | undefined): ReportedWords {
    const titled = title !== undefined && (kept === title || kept?.startsWith(`${title}\n`))
    const note = titled ? kept?.slice(title.length + 1) : kept

    return { ...(title && { title }), ...(note && { note }) }
}

/**
 * Trusted evidence for a guarded event append. No version and no status: a log line stays valid when the run
 * moves on, so the store judges the current row.
 */
export type CallbackEventEvidence = Omit<CallbackResultEvidence, 'version' | 'from' | 'to'> & {
    /**
     * Set for a run cancelled as {@link CANCELLED_UNCONFIRMED}: the store then adds to a cancelled run only,
     * however long ago it ended. With `status`, what `finish` reported, kept as `late_update`.
     */
    afterCancel?: { status?: CallbackStatus }
    /**
     * What a `finish` reported on a run it does not end: kept in the payload of the `callback_event`. With an
     * `afterCancel.status` that one is kept, and this ignored.
     */
    reported?: CallbackStatus
}

/**
 * Trusted evidence that a report proved a run started which was not known to have: as for a result, with no
 * result in it.
 */
export type CallbackStartEvidence = Omit<CallbackResultEvidence, 'from' | 'to' | 'note'> & {
    /** When it was sent. */
    startedAt: Date
}

/** `late`: the credential still matches, but the run finished longer ago than {@link EVENTS_GRACE_MS}. */
export type CallbackEventOutcome = 'added' | 'late' | 'refused'

/**
 * The store's guarded callback writers. Unlike a conditional transition, they check the run's project and
 * release and the database clock while they write, so a credential that expired or a run that moved while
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
    /**
     * Moves a queued run whose dispatch is uncertain to running, with its `status_changed` event, checking as
     * it writes what {@link commitCallbackResult} checks. Nothing looks for such a run again, so it is next
     * due at its time limit, and any links are kept in `executorState.reportedLinks`, apart from the
     * connector's `links`, which a dispatch answer can write later. False, and errors, as there.
     */
    commitCallbackStart(input: CallbackStartEvidence): Promise<boolean>
    /**
     * Adds one `callback_event` if the credential, scope and deadline still match the current run and, on the
     * database clock, the run is unfinished or within its grace. `added` too, with nothing written, when the
     * run already has the report of `by`. With `afterCancel` the run must be cancelled
     * instead, with no grace to run out, and a reported status makes the event a `late_update`. Writes nothing
     * unless it answers `added`. A thrown error is as for `commitCallbackResult`: `code: 'run.busy'` when it
     * rolled back.
     */
    appendCallbackEvent(input: CallbackEventEvidence): Promise<CallbackEventOutcome>
    /**
     * Adds the one `CALLBACK_MISMATCH` event a run gets, to the run of this organization that its provider
     * ended otherwise than `reported`. True only for the caller whose write added it. Errors as above.
     */
    recordCallbackMismatch(input: CallbackMismatch): Promise<boolean>
}

/** A workflow's word on a run that its provider ended in another way. */
export interface CallbackMismatch {
    runId: string
    orgId: string
    reported: CallbackStatus
}

/**
 * What an operator should know and the caller is not told. Log it and never send it to the caller: a store
 * error may quote SQL. An issue carries no token, hash, note or links.
 */
export type CallbackResultIssue =
    /**
     * `commitCallbackResult` or `appendCallbackEvent` threw: it rolled back for contention (`run.busy`), or
     * the outcome is unknown.
     */
    | { kind: 'unconfirmed'; operation: CallbackOperation; runId: string; error: unknown }
    /**
     * The store refused a write that the checks here allow, or the stored deadline cannot be compared. The
     * caller only sees a 401. For `finish` the run did not move and the token is still live: the run's project
     * or release is gone, or its stored timestamps are ones the guarded writers cannot compare. For `events`
     * it also covers a token that expired or was replaced, or a run that was deleted, mid-request.
     */
    | { kind: 'refused'; operation: CallbackOperation; runId: string }
    /**
     * Reading the run or the database clock failed. `recorded` true: the run could not be read back after the
     * result was written, so the caller is still told it succeeded. False: nothing was recorded and the caller
     * is told to send it again. For `authenticate`, `runId` is as the caller sent it, before any token was
     * checked: a logger must treat it as untrusted.
     */
    | { kind: 'unread'; operation: CallbackOperation; runId: string; error: unknown; recorded: boolean }
    /**
     * `finish` reported another result than the provider's, which stands (D-13.12): the workflow and its
     * provider disagree, or someone else holds the run token. Said once for a run.
     */
    | {
          kind: 'mismatch'
          operation: CallbackOperation
          runId: string
          reported: CallbackStatus
          provider: RunStatus
      }

/** Which callback route an issue came from, or `authenticate`: the token check ahead of both. */
type CallbackOperation = 'authenticate' | 'finish' | 'events'

export interface CallbackPorts {
    /** The store's guarded callback writers. */
    results: GuardedCallbackResults
    /**
     * The result mode of the run's action in the revision the run was admitted with, or undefined for a run
     * that has no admission. Throws when it cannot be read: a result must not end a run a person is to finish.
     */
    resultMode(run: { orgId: string; id: string }): Promise<ResultMode | undefined>
    tokens: RunTokens
    /** The same database's clock: the store's guarded writers judge the deadline and the grace by it. */
    clock: StoreClock
    /**
     * Receives each {@link CallbackResultIssue}: log it, never send it to the caller. Required, so that a
     * composition that forgets it does not compile and lose failures. It is not awaited, and what it throws
     * or rejects with is ignored.
     */
    onResultIssue(issue: CallbackResultIssue): void | Promise<void>
}

export type CallbackError =
    | { ok: false; status: 401; code: 'auth.unauthenticated'; detail: string }
    /** `title` heads the answer where the usual one, that the run is closed, would be wrong. */
    | { ok: false; status: 409; code: 'run.invalid_transition'; detail: string; title?: string }
    /**
     * The token could not be checked, or the result or event was not confirmed: `detail` says whether nothing
     * was recorded or the outcome is unknown. Send it again. A resent result can answer 409 if the first one
     * was in fact recorded; a resent event can then appear twice.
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

/** The one answer when a token cannot be checked, alike for every token and run id. */
const unchecked: CallbackError = {
    ok: false,
    status: 503,
    code: 'run.busy',
    detail: 'Grant could not check the run token. Nothing was recorded; send it again.'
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

const tokenIsLive = (expiresAt: Date | null | undefined, now: Date): boolean => {
    const deadline = timestamp(expiresAt)
    return Number.isFinite(deadline) && timestamp(now) < deadline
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
 * The database time to judge a token by, or undefined once the failed read is reported: answer
 * {@link unchecked} then. A sample that is no date is a failed read, not an expired token.
 */
async function databaseNow(
    ports: CallbackPorts,
    operation: CallbackOperation,
    runId: string
): Promise<Date | undefined> {
    try {
        const time = timestamp(await ports.clock.now())
        if (!Number.isFinite(time))
            throw new Error('The database clock returned no usable time. Check the database server clock.')
        return new Date(time)
    } catch (error) {
        report(ports, { kind: 'unread', operation, runId, error, recorded: false })
        return undefined
    }
}

/**
 * Checks the token before anything reads the request body. One answer for a wrong token, another run's
 * token, a missing run and an expired token, so a caller learns nothing about runs it has no token for. A
 * token of the wrong shape gets that answer with nothing read. For the others a failed read of the run or of
 * the database clock answers 503, again alike for every token and id.
 */
export async function authenticateRunToken(
    ports: CallbackPorts,
    runId: string,
    token: string
): Promise<{ ok: true; run: AuthenticatedRun } | CallbackError> {
    if (ports.tokens.isWellFormed?.(token) === false) return unauthenticated

    let run: GuardedRunDetail | undefined
    try {
        run = await ports.results.getRunDetail(runId)
    } catch (error) {
        report(ports, { kind: 'unread', operation: 'authenticate', runId, error, recorded: false })
        return unchecked
    }
    // Bind verification to the actual stored identity and hash, even if an adapter shares its row.
    const id = run?.id
    const orgId = run?.orgId
    const storedHash = run?.callbackTokenHash
    const hash = credentialKey(ports.tokens, storedHash)
    const matches = await ports.tokens.verify(token, hash !== null && storedHash ? storedHash : NO_HASH)
    // Read for every caller, so that a failed read does not tell whether the token matched.
    const now = await databaseNow(ports, 'authenticate', runId)
    if (!now) return unchecked

    if (
        !run ||
        hash === null ||
        !matches ||
        !tokenIsLive(run.callbackTokenExpiresAt, now) ||
        run.id !== id ||
        run.orgId !== orgId ||
        credentialKey(ports.tokens, run.callbackTokenHash) !== hash
    ) {
        return unauthenticated
    }

    return { ok: true, run: run as AuthenticatedRun }
}

const conflict = (run: RunDetail, detail: string): Extract<CallbackError, { status: 409 }> => ({
    ok: false,
    status: 409,
    code: 'run.invalid_transition',
    detail: `Run #${run.number} is ${run.status}. ${detail}`
})

/** A dispatch Grant gave up looking for may still have started a run, which can report its result. */
const lostDispatch = (run: RunDetail) =>
    run.status === 'dispatch_failed' && run.result?.error?.code === 'correlation_timeout'

type CallbackFrom = CallbackResultEvidence['from']

/** The run ended as its provider said: the reconciler keeps the provider's own word with the result. */
export const endedByProvider = ({ status, result }: RunDetail) =>
    (status === 'succeeded' || status === 'failed' || status === 'cancelled') &&
    result?.providerStatus !== undefined

const cancelledUnconfirmed = (run: RunDetail) =>
    run.status === 'cancelled' && run.result?.error?.code === CANCELLED_UNCONFIRMED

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

/**
 * The note and links of a report as they are stored and returned, in no other form: credentials replaced, and
 * a link that is not plain left out.
 */
const redactedDetails = ({ note, links }: EventInput): EventInput => {
    // Judged as it was sent: what replaces a credential is not what was in the address.
    const plain = links?.filter(({ url }) => isPlainLink(url)) ?? []

    return {
        ...(note !== undefined && { note: redactSecrets(note) }),
        ...(plain.length > 0 && {
            links: plain.map(({ label, url }) => ({ label: redactSecrets(label), url: redactSecrets(url) }))
        })
    }
}

const RECORDED_FIRST = 'Another result was recorded first.'

/** Attempts before giving up on a run whose status keeps changing under us. */
const FINISH_ATTEMPTS = 3

export async function finishRunByCallback(
    ports: CallbackPorts,
    authenticatedRun: AuthenticatedRun,
    input: FinishInput
): Promise<CallbackResult> {
    const details = redactedDetails(input)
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
        tokenIsLive(run.callbackTokenExpiresAt, now)
    let run: GuardedRunDetail = authenticatedRun
    let now = await databaseNow(ports, 'finish', id)
    if (!now) return unchecked

    let admitted: { mode: ResultMode | undefined } | undefined
    for (let attempt = 0; attempt < FINISH_ATTEMPTS; attempt++) {
        if (!credentialValid(run, now)) return unauthenticated
        const from = finishable(run, input.status)
        const ignored = () =>
            conflict(
                run,
                attempt === 0 ? 'Its result was already recorded, so this one was ignored.' : RECORDED_FIRST
            )

        // A run its provider ended takes no result, but what its workflow says of it is kept and compared.
        const byProvider = !from && endedByProvider(run)
        // A timed-out run takes no `cancelled`, but some runs still have that report noted.
        if (!from && !byProvider && run.status !== 'timed_out') {
            return cancelledUnconfirmed(run) ? noteFinish(ports, run, input.status, details) : ignored()
        }
        // Read only where it matters: a run with a result of its own is answered without it.
        if (!admitted) {
            try {
                admitted = { mode: await ports.resultMode({ orgId, id }) }
            } catch (error) {
                report(ports, { kind: 'unread', operation: 'finish', runId: id, error, recorded: false })
                // Its result stands either way, so the report is not asked for again.
                if (byProvider) return ignored()
                return {
                    ok: false,
                    status: 503,
                    code: 'run.busy',
                    detail: `Grant could not check how run #${run.number} is finished. Nothing was recorded; send it again.`
                }
            }
        }
        if (admitted.mode === 'provider_status') {
            return reportBesideProvider(ports, run, input.status, details)
        }
        if (admitted.mode === 'manual') {
            return reportToPerson(ports, run, input.status, details, credentialValid)
        }
        if (!from) return ignored()

        // A deadline the store cannot compare exactly guards nothing.
        if (!run.guardedCallbackDeadline) {
            report(ports, { kind: 'refused', operation: 'finish', runId: id })
            return unauthenticated
        }

        let won: boolean
        try {
            // The store checks this evidence again against the current row, its scope and the database clock.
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

            report(ports, { kind: 'unconfirmed', operation: 'finish', runId: id, error })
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
                report(ports, { kind: 'unread', operation: 'finish', runId: id, error, recorded: true })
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
            report(ports, { kind: 'unread', operation: 'finish', runId: id, error, recorded: false })
            return {
                ok: false,
                status: 503,
                code: 'run.busy',
                detail: `Grant could not read run #${run.number} again. Nothing was recorded; send it again.`
            }
        }

        // The run disappeared.
        if (!current) return unauthenticated
        // Also what the next attempt judges the token by.
        now = await databaseNow(ports, 'finish', id)
        if (!now) return unchecked
        // The token expired, or the run moved on to another dispatch attempt.
        if (!credentialValid(current, now)) return unauthenticated

        if (current.version === run.version && current.status === run.status) {
            // Nothing moved and the token is live, so the store refused for the run's scope or timestamps.
            report(ports, { kind: 'refused', operation: 'finish', runId: id })
            return unauthenticated
        }

        run = current
    }

    // The run read after the last refused write may already be final.
    if (cancelledUnconfirmed(run)) return noteFinish(ports, run, input.status, details)
    if (!finishable(run, input.status)) return conflict(run, RECORDED_FIRST)

    return {
        ok: false,
        status: 503,
        code: 'run.busy',
        detail: `Run #${run.number} kept changing while Grant recorded the result. Nothing was recorded; send it again.`
    }
}

/**
 * `finish` on a run of result mode `provider_status` ends nothing: the provider's word stands (D-13.12), since
 * a run token can be read by others than the workflow. The report is kept on the run. One that was not known
 * to have started stays so: the search for it is what finds the run Grant then asks the provider about.
 */
async function reportBesideProvider(
    ports: CallbackPorts,
    judged: GuardedRunDetail,
    status: CallbackStatus,
    details: EventInput
): Promise<CallbackResult> {
    const noted = await addReport(ports, judged, details, status)
    if (!noted.ok) return noted

    // Read after the note: whoever ended the run without seeing it is seen here.
    let run = judged
    try {
        run = (await ports.results.getRunDetail(judged.id)) ?? judged
    } catch (error) {
        report(ports, { kind: 'unread', operation: 'finish', runId: judged.id, error, recorded: true })
    }

    if (endedByProvider(run) && run.status !== status) {
        const { id: runId, orgId } = run

        try {
            if (await ports.results.recordCallbackMismatch({ runId, orgId, reported: status })) {
                report(ports, {
                    kind: 'mismatch',
                    operation: 'finish',
                    runId,
                    reported: status,
                    provider: run.status
                })
            }
        } catch (error) {
            report(ports, { kind: 'unconfirmed', operation: 'finish', runId, error })
        }
    }

    if (run.status !== 'queued' && run.status !== 'running') {
        return conflict(run, 'It has ended, so what you reported was only noted on it.')
    }

    return {
        ...conflict(
            run,
            'Grant takes how this run went from its provider, so what you reported did not end it. It is noted on the run.'
        ),
        title: 'The provider says how this run went'
    }
}

/** Sent, as far as Grant knows: nothing has said yet whether it started. */
const notKnownToHaveStarted = (run: RunDetail) => run.status === 'queued' && run.dispatchUncertain

/** When it was sent, which is when it started. A run that says nothing usable started when last written. */
function sentAt(run: RunDetail): Date {
    const sent = new Date(String(run.executorState?.dispatchedAt))
    return Number.isNaN(sent.getTime()) ? run.updatedAt : sent
}

/** The start is stored and the report is not: never an answer that says nothing was recorded. */
const startedNotNoted = (run: RunDetail): CallbackError => ({
    ok: false,
    status: 503,
    code: 'run.busy',
    detail: `Grant recorded that run #${run.number} started, but did not note what you reported. Send it again.`
})

/**
 * `finish` on a run of result mode `manual` ends nothing: a person says how such a run went. The report is kept
 * on the run instead. It does show that a run not known to have started did, so that one is moved to running.
 */
async function reportToPerson(
    ports: CallbackPorts,
    judged: GuardedRunDetail,
    status: CallbackStatus,
    details: EventInput,
    credentialValid: (run: GuardedRunDetail, now: Date) => boolean
): Promise<CallbackResult> {
    let run = judged
    let started = false
    const busy = (detail: string): CallbackError => ({ ok: false, status: 503, code: 'run.busy', detail })
    const refused = (): CallbackError => {
        report(ports, { kind: 'refused', operation: 'finish', runId: run.id })
        return unauthenticated
    }

    for (let attempt = 0; notKnownToHaveStarted(run); attempt++) {
        if (attempt === FINISH_ATTEMPTS) {
            return busy(`Run #${run.number} kept changing. Nothing was noted on it; send it again.`)
        }
        // A deadline the store cannot compare exactly guards nothing.
        if (!run.guardedCallbackDeadline) return refused()

        try {
            // False when the run is no longer as it was read: what it is now is judged again.
            started = await ports.results.commitCallbackStart({
                runId: run.id,
                orgId: run.orgId,
                projectId: run.projectId,
                releaseId: run.releaseId,
                version: run.version,
                hash: run.callbackTokenHash ?? '',
                expiresAt: run.guardedCallbackDeadline,
                startedAt: sentAt(run),
                ...(details.links && { links: details.links })
            })
        } catch (error) {
            const rolledBack = (error as { code?: unknown } | null)?.code === 'run.busy'

            report(ports, { kind: 'unconfirmed', operation: 'finish', runId: run.id, error })
            return busy(
                rolledBack
                    ? `Run #${run.number} was busy. Nothing was recorded; send it again.`
                    : `Grant could not confirm that it recorded that run #${run.number} started. Send it again.`
            )
        }

        let current: GuardedRunDetail | undefined
        try {
            current = await ports.results.getRunDetail(run.id)
        } catch (error) {
            report(ports, { kind: 'unread', operation: 'finish', runId: run.id, error, recorded: started })
            if (!started) {
                return busy(
                    `Grant could not read run #${run.number} again. Nothing was recorded; send it again.`
                )
            }
            // The start is stored, so the report is noted on what that write made of the run.
            current = { ...run, status: 'running', dispatchUncertain: false }
        }
        if (!current) return unauthenticated
        const now = await databaseNow(ports, 'finish', run.id)
        if (!now) return started ? startedNotNoted(run) : unchecked
        if (!credentialValid(current, now)) return unauthenticated
        // Nothing moved and the token is live, so the store refused for the run's scope or timestamps.
        if (!started && current.version === run.version && current.status === run.status) return refused()
        run = current
    }

    if (cancelledUnconfirmed(run)) return noteFinish(ports, run, status, details, started)
    const noted = await addReport(ports, run, details, status, started)
    if (!noted.ok) return noted

    // The answer says what the run is now: it may have ended since it was read.
    try {
        run = (await ports.results.getRunDetail(run.id)) ?? run
    } catch (error) {
        report(ports, { kind: 'unread', operation: 'finish', runId: run.id, error, recorded: true })
    }
    if (run.status !== 'queued' && run.status !== 'running') {
        return conflict(run, 'It has ended, so what you reported was only noted on it.')
    }

    const said = [
        'A person finishes this run in Grant, so what you reported did not end it.',
        started &&
            run.status === 'running' &&
            'It does show that the run started, so the run is now running.',
        'It is noted on the run.'
    ]

    return { ...conflict(run, said.filter(Boolean).join(' ')), title: 'A person finishes this run' }
}

/**
 * What `finish` reports for a run cancelled while it might still have been working. The run stays cancelled,
 * holding no lock, and the report is kept on it rather than dropped. The same report sent again, as after a 503
 * whose write had landed, is noted again: two notes of one report change nothing, and none would lose it.
 */
async function noteFinish(
    ports: CallbackPorts,
    run: GuardedRunDetail,
    status: CallbackStatus,
    details: EventInput,
    started = false
): Promise<CallbackResult> {
    const noted = await addReport(ports, run, details, status, started)
    if (!noted.ok) return noted

    return conflict(
        run,
        'It was cancelled while it might still have been working, and stays cancelled. What you reported is noted on it.'
    )
}

export async function appendRunEventByCallback(
    ports: CallbackPorts,
    run: AuthenticatedRun,
    input: EventInput
): Promise<CallbackResult> {
    return addReport(ports, run, input)
}

/** The same ports, writing as `by`. `mayEnd` false: nothing this reports moves a run. */
function reportingAs(ports: CallbackPorts, by: ReportedBy, mayEnd: boolean): CallbackPorts {
    const { results } = ports

    return {
        ...ports,
        results: {
            getRunDetail: (id) => results.getRunDetail(id),
            commitCallbackResult: (input) => results.commitCallbackResult({ ...input, by }),
            commitCallbackStart: (input) => results.commitCallbackStart({ ...input, by }),
            appendCallbackEvent: (input) => results.appendCallbackEvent({ ...input, by }),
            recordCallbackMismatch: (input) => results.recordCallbackMismatch(input)
        },
        // Its caller is believed less than a run token's holder: it ends a run only where the action says
        // that its workflow reports, never one that `finish` would end for lack of another word.
        async resultMode(run) {
            // Not asked where it makes no difference: it cannot be said of every run.
            if (!mayEnd) return 'provider_status'
            const mode = await ports.resultMode(run)

            return mode === 'callback' || mode === 'manual' ? mode : 'provider_status'
        }
    }
}

/**
 * `finish` for a report that came with no run token, on the same guarded path: the composition checked who
 * sent it, and chose the run. The run's token must still be live, as the writers compare it. A report that
 * ends nothing is noted on the run, as far as `finish` notes one.
 */
export const finishRunByReport = (
    ports: CallbackPorts,
    run: GuardedRunDetail,
    input: FinishInput,
    by: ReportedBy,
    { mayEnd }: { mayEnd: boolean }
): Promise<CallbackResult> =>
    finishRunByCallback(reportingAs(ports, by, mayEnd), run as AuthenticatedRun, input)

/** `events` for such a report. */
export const noteRunByReport = (
    ports: CallbackPorts,
    run: GuardedRunDetail,
    input: EventInput,
    by: ReportedBy
): Promise<CallbackResult> =>
    appendRunEventByCallback(reportingAs(ports, by, false), run as AuthenticatedRun, input)

/**
 * One `callback_event`. With `finished` it keeps what `finish` reported on a run it does not end, as a
 * `late_update` where that came after a cancellation. `started`: the same request just recorded that the run
 * started, so an answer that it was not added says that too.
 */
async function addReport(
    ports: CallbackPorts,
    run: GuardedRunDetail,
    input: EventInput,
    finished?: CallbackStatus,
    started = false
): Promise<CallbackResult> {
    const operation = finished ? 'finish' : 'events'
    const cancelled = cancelledUnconfirmed(run)
    const afterCancel = cancelled ? { ...(finished && { status: finished }) } : undefined
    // Recheck the observed deadline after reading the body.
    const now = await databaseNow(ports, operation, run.id)
    if (!now) return started ? startedNotNoted(run) : unchecked
    if (!tokenIsLive(run.callbackTokenExpiresAt, now)) return unauthenticated

    // The store judges the grace as it writes. A finish time nobody can read has none.
    const active = run.status === 'queued' || run.status === 'running' || afterCancel !== undefined
    if (!active && !Number.isFinite(timestamp(run.finishedAt ?? run.updatedAt))) {
        return conflict(run, 'Its finish time is invalid. Ask an administrator to check the run record.')
    }

    const { id: runId, orgId, projectId, releaseId, guardedCallbackDeadline: expiresAt } = run
    const refused = (): CallbackError => {
        report(ports, { kind: 'refused', operation, runId })
        return unauthenticated
    }
    // A deadline the store cannot compare exactly guards nothing.
    if (!expiresAt) return refused()

    let outcome: CallbackEventOutcome
    try {
        outcome = await ports.results.appendCallbackEvent({
            runId,
            orgId,
            projectId,
            releaseId,
            hash: run.callbackTokenHash ?? '',
            expiresAt,
            ...(afterCancel && { afterCancel }),
            ...(!cancelled && finished && { reported: finished }),
            ...redactedDetails(input)
        })
    } catch (error) {
        const rolledBack = (error as { code?: unknown } | null)?.code === 'run.busy'

        let unconfirmed =
            operation === 'finish'
                ? `Grant could not confirm that it noted the reported result on run #${run.number}. Send it again; it may then be noted twice.`
                : `Grant could not confirm that it added the event to run #${run.number}. Send it again; it may then appear twice.`
        if (started) {
            unconfirmed = `Grant recorded that run #${run.number} started, but could not confirm that it noted what you reported. Send it again; it may then be noted twice.`
        }

        report(ports, { kind: 'unconfirmed', operation, runId, error })
        if (rolledBack && started) return startedNotNoted(run)
        return {
            ok: false,
            status: 503,
            code: 'run.busy',
            detail: rolledBack
                ? `Run #${run.number} was busy. Nothing was recorded; send it again.`
                : unconfirmed
        }
    }

    if (outcome === 'added') return { ok: true, run }
    if (outcome === 'late') {
        // No status here: the one read at authentication can be from before the run finished.
        return {
            ok: false,
            status: 409,
            code: 'run.invalid_transition',
            detail: `Run #${run.number} finished more than 15 minutes ago and takes no more events.`
        }
    }

    // The run moved, was deleted, or its token was replaced or expired: nothing was saved.
    return refused()
}
