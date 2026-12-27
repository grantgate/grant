// SPDX-License-Identifier: Apache-2.0
// How far a run has come, as stations of a line: asked, approved, sent, running, done. It says only what the
// run itself keeps: the time Grant sent it, not when the provider picked it up.

import type { ExecutorKind } from '@grantgate/config-model'
import type { Step } from '@grantgate/ui'
import type { RunDetail } from '../api.ts'
import { isOver } from './run-outcome.ts'
import { nameOf } from './run-who.tsx'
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
        return [{ ...station, name: 'Rejected', state: 'bad', at: no?.at, more: no && nameOf(no.by) }]

    const last = approved.at(-1)
    if (run.approvals.recorded >= required)
        return [
            {
                ...station,
                name: 'Approved',
                state: 'done',
                at: last?.at,
                more: `${last ? `${nameOf(last.by)}, ` : ''}${run.approvals.recorded} of ${required}`
            }
        ]

    return [{ ...station, state: 'next', said: status === 'expired' ? 'expired' : 'not given' }]
}

function sentStation(run: RunDetail): Station {
    // Nothing is sent for a run that is done by hand: it only starts.
    const byHand = run.executor === 'manual.checklist'
    const station = { key: 'sent', name: byHand ? 'Started' : 'Sent' }
    const followed = run.resultMode === 'fire_and_forget' ? ', not followed' : ''
    const to = byHand ? 'by hand' : `to ${providerOf(run.executor)}${followed}`

    if (run.startedAt) return { ...station, state: 'done', at: run.startedAt, more: to }
    const end = run.finishedAt ?? undefined
    const unsure = run.unstarted === 'not_known'
    if (run.status === 'dispatch_failed')
        return unsure
            ? { ...station, state: 'bad', said: 'not known', at: end, more: to }
            : { ...station, state: 'bad', said: 'failed', at: end }
    // It may be there, or on its way: the line does not say that it was not reached.
    if (unsure)
        return isOver(run.status)
            ? { ...station, state: 'bad', said: 'not known', more: to }
            : { ...station, state: 'hold', said: 'no answer yet', more: to }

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

export const stationsOf = (run: RunDetail, now: number): Station[] => [
    {
        key: 'asked',
        name: 'Asked',
        state: 'done',
        at: run.createdAt,
        more: nameOf(run.requester)
    },
    ...approvalStation(run),
    sentStation(run),
    // Where Grant only sends, the line ends there: it hears nothing of the run or of its end.
    ...(run.resultMode === 'fire_and_forget' ? [] : [runningStation(run, now), doneStation(run)])
]
