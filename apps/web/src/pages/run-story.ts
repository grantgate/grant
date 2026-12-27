// SPDX-License-Identifier: Apache-2.0
// How far a run has come, as stations of a line: asked, approved, sent, running, done. It says only what the
// run itself keeps: the time Grant sent it, not when the provider picked it up.

import type { ExecutorKind } from '@grantgate/config-model'
import type { Step } from '@grantgate/ui'
import type { RunDetail, RunEvent } from '../api.ts'
import { isOver } from './run-outcome.ts'
import type { Actor } from './run-who.tsx'
import { durationText } from './shown.ts'

/** The provider's name, where the kind of executor says it. */
export const providerOf = (executor: ExecutorKind | null) =>
    executor === 'github.workflow_dispatch' ? 'GitHub' : 'the provider'

/** A station; `at` is a moment for the page to write in the reader's zone, before `said`. */
export interface Station {
    key: string
    name: string
    state: NonNullable<Step['state']>
    at?: string
    said?: string
    /** Who did it, named before `more`. */
    who?: Actor
    more?: string
}

const ahead = (key: string, name: string): Station => ({ key, name, state: 'next' })

function approvalStation(run: RunDetail): Station[] {
    const { approval, status } = run
    if (!approval) return []
    const { required, decisions, expiresAt } = approval
    const approved = decisions.filter((each) => each.decision === 'approved')
    const station = { key: 'approval', name: 'Approval' }

    if (status === 'awaiting_approval') {
        const so = `${approval.counting ?? approved.length} of ${required} so far`

        return [{ ...station, state: 'hold', ...(expiresAt && { said: 'expires', at: expiresAt }), more: so }]
    }
    const no = decisions.find((each) => each.decision === 'rejected')
    if (status === 'rejected')
        return [{ ...station, name: 'Rejected', state: 'bad', at: no?.at, who: no?.by }]

    const last = approved.at(-1)
    if (run.approvals.recorded >= required)
        return [
            {
                ...station,
                name: 'Approved',
                state: 'done',
                at: last?.at,
                who: last?.by,
                more: `${run.approvals.recorded} of ${required}`
            }
        ]

    return [{ ...station, state: 'next', said: status === 'expired' ? 'expired' : 'not given' }]
}

/** Core's IN_FLIGHT_GRACE_MS: longer than a send takes. */
const IN_FLIGHT_MS = 60_000

/** Whether a send claimed by `attempt` has had its time by `at`. */
export const overdue = (attempt: RunEvent, at: number) => at - Date.parse(attempt.createdAt) > IN_FLIGHT_MS

/** Whether the newest send may still be on its way at `at`: Grant cancels nothing under it until it is over. */
export function sending(events: RunEvent[], at: number) {
    const claimed = events.findLast(({ type }) => type === 'dispatch_attempt')

    return claimed !== undefined && !overdue(claimed, at)
}

/**
 * What the record has, at `at`, of a send with no run to show for it. `accepted`: the provider took it.
 * `silent`: no answer came. `unclear`: an answer that settles nothing, or none written because Grant stopped.
 * `dispatchUncertain` alone does not say: it is set before the request leaves (core's dispatch.ts).
 */
export function unanswered(events: RunEvent[], at: number) {
    const last = events.findLast(({ type }) => type === 'dispatch_attempt' || type === 'dispatch_result')
    if (last?.type === 'dispatch_attempt') return overdue(last, at) ? 'unclear' : undefined
    if (!last?.payload.uncertain) return undefined
    const { reason } = last.payload

    return reason === 'accepted' ? 'accepted' : reason === 'timeout' ? 'silent' : 'unclear'
}

const WAITS = { accepted: 'not found yet', silent: 'no answer yet', unclear: 'not known yet' }

const REPORTS: Record<string, string> = {
    succeeded: 'it succeeded',
    failed: 'it failed',
    cancelled: 'it was cancelled'
}

/**
 * What a run said of its end after Grant had cancelled it, in words; the newest report. A late report also
 * ends a run that had timed out or not started, which then stands as reported and not as cancelled.
 */
export function reportedAfter({ status: stands }: RunDetail, events: RunEvent[]) {
    if (stands !== 'cancelled') return undefined
    const late = events.findLast(
        ({ type, payload }) => type === 'late_update' && Object.hasOwn(REPORTS, String(payload.status))
    )
    if (!late) return undefined
    const { status, note } = late.payload

    return { said: REPORTS[String(status)], note: typeof note === 'string' ? note : undefined }
}

function sentStation(run: RunDetail, sent: ReturnType<typeof unanswered>, reported: boolean): Station {
    // Nothing is sent for a run that is done by hand: it only starts.
    const byHand = run.executor === 'manual.checklist'
    const station = { key: 'sent', name: byHand ? 'Started' : 'Sent' }
    const followed = run.resultMode === 'fire_and_forget' ? ', not followed' : ''
    const to = byHand ? 'by hand' : `to ${providerOf(run.executor)}${followed}`

    if (run.startedAt) return { ...station, state: 'done', at: run.startedAt, more: to }
    // It reported its end, so it did arrive.
    if (reported) return { ...station, state: 'done', more: to }
    const end = run.finishedAt ?? undefined
    const unsure = run.unstarted === 'not_known'
    if (run.status === 'dispatch_failed')
        return unsure
            ? { ...station, state: 'bad', said: 'not known', at: end, more: to }
            : { ...station, state: 'bad', said: 'failed', at: end }
    // It may be there, or on its way: the line does not say that it was not reached.
    if (unsure && isOver(run.status)) return { ...station, state: 'bad', said: 'not known', more: to }
    if (unsure && !sent) return { ...station, state: 'now', said: 'sending', more: to }
    if (unsure && sent) return { ...station, state: 'hold', said: WAITS[sent], more: to }

    return { ...station, state: 'next', ...(run.status === 'queued' && { said: 'queued' }) }
}

function runningStation(run: RunDetail, now: number): Station {
    const { startedAt, finishedAt, status } = run
    const station = { key: 'running', name: 'Running' }

    if (status === 'running')
        return { ...station, state: 'now', ...(startedAt && { said: 'since', at: startedAt }) }
    if (!startedAt || !isOver(status)) return ahead('running', 'Running')
    const end = finishedAt ? Date.parse(finishedAt) : now

    return { ...station, state: 'done', said: `for ${durationText(end - Date.parse(startedAt))}` }
}

const ENDS: Partial<Record<RunDetail['status'], [name: string, state: Station['state']]>> = {
    succeeded: ['Done', 'done'],
    failed: ['Failed', 'bad'],
    timed_out: ['Timed out', 'bad'],
    cancelled: ['Cancelled', 'bad']
}

function doneStation(run: RunDetail): Station {
    const end = ENDS[run.status]
    // Cancelled before anything was sent is an end too, but not one of the line's last station.
    if (!end || (run.status === 'cancelled' && run.unstarted === 'never')) return ahead('done', 'Done')
    const [name, state] = end

    return { key: 'done', name, state, ...(run.finishedAt && { at: run.finishedAt }) }
}

export const stationsOf = (
    run: RunDetail,
    sent: ReturnType<typeof unanswered>,
    reported: boolean,
    now: number
): Station[] => [
    {
        key: 'asked',
        name: 'Asked',
        state: 'done',
        at: run.createdAt,
        who: run.requester
    },
    ...approvalStation(run),
    sentStation(run, sent, reported),
    // Where Grant only sends, the line ends there: it hears nothing of the run or of its end.
    ...(run.resultMode === 'fire_and_forget' ? [] : [runningStation(run, now), doneStation(run)])
]
