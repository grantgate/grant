// SPDX-License-Identifier: Apache-2.0
// Which run of a release a deploy result of the older release route can be about (.plan/15 §7.4): one that
// Grant sent, or a checklist being worked through. The old payload has no run id, and pipelines move to Grant
// one at a time, so a deploy that Grant did not start may report beside a run that is open: a run is ended
// only where nothing else could be meant.

import { type Action, type Environment, resultModeOf } from '@grantgate/config-model'
import { CANCELLED_UNCONFIRMED, EVENTS_GRACE_MS, type GuardedRunDetail } from '@grantgate/core'

/** A run of the release with what it was admitted as; no `action` when that cannot be read. */
export interface SentRun {
    run: GuardedRunDetail
    action?: Action
    environment?: Environment | null
    /** Whether it has had a report: one of this route, or its own run token's that ended it. */
    reported?: boolean
}

/** What a report says that tells runs apart. */
export interface RunReport {
    /** As `runUrlKey` gives it: absent when the report names no run URL, null when no run can have it. */
    runUrl?: string | null
    action?: string
    environment?: string
}

export type RunChoice<Run extends SentRun = SentRun> =
    /** `url`: the report's URL is its own and no other's. `fallback`: it is the only run left to mean. */
    | { kind: 'run'; sent: Run; by: 'url' | 'fallback' }
    | { kind: 'several'; runs: Run[] }
    /**
     * `mightBe`: the one run it could be of and that it cannot be tied to: its URL is not known yet, or it is a
     * checklist. `ruledOut`: the runs that have the report's URL and are not of the action or environment it
     * names. `over`: the runs of a shared URL, none of which can take a result any more.
     */
    | { kind: 'none'; mightBe?: Run; ruledOut?: Run[]; over?: Run[] }

/** The longest address a run is taken to have: far more than any provider's. */
const MAX_RUN_URL = 2048

/** Not a pattern: one that ends in `$` takes a second or a minute to fail on a long run of slashes. */
function withoutTrailingSlashes(path: string) {
    let end = path.length

    while (end > 0 && path[end - 1] === '/') end -= 1

    return path.slice(0, end)
}

/**
 * A run URL as two are compared: the host in lower case, no trailing slash, and no attempt of a GitHub run.
 * Nothing looser. Text that is no URL is compared as it is. Undefined: nothing was given. Null: what was
 * given is no run's address, being no text or too long.
 */
export function runUrlKey(value: unknown): string | null | undefined {
    if (value === undefined || value === null) return undefined
    if (typeof value !== 'string') return null
    const text = value.trim()

    if (!text) return undefined
    // Before anything reads it through: it can be as long as the whole body.
    if (text.length > MAX_RUN_URL) return null

    try {
        const { protocol, host, pathname, search, hash } = new URL(text)
        const path = withoutTrailingSlashes(pathname).replace(/(\/actions\/runs\/\d+)\/attempts\/\d+$/, '$1')

        return `${protocol}//${host}${path}${search}${hash}`
    } catch {
        return text
    }
}

/** Whether the executor will never give the run a URL: not that Grant does not have it yet. */
const neverLearnsUrl = ({ run, action }: SentRun) =>
    action?.executor.kind === 'http.request' && run.externalRef !== null && !run.externalRef.url

/** Whether the run's token and status still let something of a report be written on it. */
function writable({ run }: SentRun, now: Date) {
    const { status, result, callbackTokenExpiresAt: until } = run

    if (!until || now >= until) return false

    return (
        status === 'queued' ||
        status === 'running' ||
        status === 'timed_out' ||
        (status === 'dispatch_failed' && result?.error?.code === 'correlation_timeout') ||
        (status === 'cancelled' && result?.error?.code === CANCELLED_UNCONFIRMED)
    )
}

/** Whether it ended so lately that it still takes notes. */
const endedLately = ({ run }: SentRun, now: Date) =>
    Boolean(run.finishedAt) && now.getTime() - (run.finishedAt as Date).getTime() <= EVENTS_GRACE_MS

/** A run whose result a report may still be, and that can still take something of it. */
export function isOpen(sent: SentRun, now: Date) {
    if (!writable(sent, now)) return false
    const { status } = sent.run
    if (status !== 'timed_out' && status !== 'dispatch_failed') return true

    // Given up on: noted for a while, and later only taken by a report that may still end it.
    const { action, environment } = sent
    const mayEnd = action && resultModeOf(action) === 'callback' && environment?.protected !== true

    return endedLately(sent, now) || Boolean(mayEnd)
}

/** A checklist being worked through: nothing was sent for it, so it has no token and takes no report. */
const isWorkedOn = ({ run }: SentRun) => run.status === 'running' && !run.callbackTokenExpiresAt

/** A dispatch that the provider refused started nothing: no deploy of it is there to report. */
const wasRefused = ({ run }: SentRun) =>
    run.status === 'dispatch_failed' && run.result?.error?.code !== 'correlation_timeout'

/** A run that only just ended with no report of it: the next report may be its own, come late. */
const awaitsReport = (sent: SentRun, now: Date) =>
    !sent.reported && !wasRefused(sent) && endedLately(sent, now)

/** A run that a report naming no run of its own can be taken for: an open one, or one that just ended. */
const takesReport = (sent: SentRun, now: Date) => isOpen(sent, now) || awaitsReport(sent, now)

/** Whether a report that names no run could be about this one. */
const couldMean = (sent: SentRun, now: Date) => takesReport(sent, now) || isWorkedOn(sent)

const same = (named: string, ...known: Array<string | undefined>) =>
    known.some((name) => name?.toLowerCase() === named.toLowerCase())

/** A run of another action or environment than the report names is not the report's. */
const asNamed =
    ({ action, environment }: RunReport) =>
    (sent: SentRun) =>
        (action === undefined || same(action, sent.action?.id, sent.action?.label)) &&
        (environment === undefined || same(environment, sent.environment?.id, sent.environment?.name))

/** Whether the run could be the one a report is about: what it was admitted as matters for no other. */
export const mayBeMeant = (sent: SentRun, { runUrl }: RunReport, now: Date) =>
    writable(sent, now) || isWorkedOn(sent) || awaitsReport(sent, now) || hasUrl(sent, runUrl)

const hasUrl = ({ run }: SentRun, runUrl: RunReport['runUrl']) =>
    Boolean(runUrl) && runUrlKey(run.externalRef?.url) === runUrl

/** The runs that have the report's URL: one alone, and it names that run; several, as a job page, none. */
export const runsWithUrl = <Run extends SentRun>(runs: readonly Run[], { runUrl }: RunReport) =>
    runs.filter((sent) => hasUrl(sent, runUrl))

export function chooseRun<Run extends SentRun>(
    runs: readonly Run[],
    report: RunReport,
    now: Date
): RunChoice<Run> {
    const { runUrl } = report
    const named = asNamed(report)
    // Every run's URL is compared: that of a run the names rule out is still not nobody's.
    const withUrl = runsWithUrl(runs, report)

    if (withUrl.length > 0) {
        const equal = withUrl.filter(named)
        if (equal.length === 0) return { kind: 'none', ruledOut: withUrl }
        const [alone] = equal

        if (withUrl.length === 1 && alone) return { kind: 'run', sent: alone, by: 'url' }

        // A shared URL says no run: what is left is which of them it could be about, as with no URL.
        const meant = equal.filter((sent) => couldMean(sent, now))
        const [only, ...more] = meant

        if (more.length > 0) return { kind: 'several', runs: meant }
        if (!only || !takesReport(only, now)) return { kind: 'none', over: equal }

        return { kind: 'run', sent: only, by: 'fallback' }
    }

    // With a URL that is no run's, a run whose URL is known is another one.
    const meant = runs
        .filter(named)
        .filter((sent) => couldMean(sent, now) && (runUrl === undefined || !sent.run.externalRef?.url))
    const [only, ...more] = meant

    if (more.length > 0) return { kind: 'several', runs: meant }
    if (!only) return { kind: 'none' }
    if (isWorkedOn(only)) return { kind: 'none', mightBe: only }
    if (!takesReport(only, now)) return { kind: 'none' }
    if (runUrl !== undefined && !neverLearnsUrl(only)) return { kind: 'none', mightBe: only }

    return { kind: 'run', sent: only, by: 'fallback' }
}
