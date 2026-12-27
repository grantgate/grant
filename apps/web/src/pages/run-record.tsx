// SPDX-License-Identifier: Apache-2.0
// What has happened to a run, oldest first (05 §7). The page's answer holds the latest events; older ones
// are read from the start of the record when asked for.

import { Stamp, StatusStamp, type Step, Trail } from '@grantgate/ui'
import { useInfiniteQuery } from '@tanstack/react-query'
import { memo, useMemo, useState } from 'react'
import type { RunAnswer, RunDetail, RunEvent } from '../api.ts'
import { type PinnedOrganization, useAskAgainOnError } from '../org-gate.tsx'
import { ErrorNote } from '../ui.tsx'
import { tryAgain } from './release-runs.tsx'
import { isOver } from './run-outcome.ts'
import { reportedAfter } from './run-story.ts'
import { Tail, tailOf } from './run-who.tsx'
import { actorOf, eventText, isVote, known } from './run-words.ts'
import { momentText, timeText } from './shown.ts'

type RecordProps = {
    answer: RunAnswer
    organization: PinnedOrganization
    /** Whether the page still reads the run. */
    following: boolean
    now: number
}

export function RunRecord({ answer, organization, following, now }: RecordProps) {
    const { run, events, olderEvents } = answer
    const { id: org, client, stopped } = organization
    const [wanted, setWanted] = useState(false)
    const first = events[0]?.id ?? 0
    const older = useInfiniteQuery({
        queryKey: ['run-events', org, run.id],
        queryFn: ({ pageParam }) => client.runEvents(run.id, pageParam),
        initialPageParam: 0,
        // Read on until what is read reaches the latest events.
        getNextPageParam: (_page, pages) => {
            const last = pages.flatMap((page) => page.events).at(-1)?.id

            return last !== undefined && last < first ? last : undefined
        },
        enabled: wanted && !stopped,
        // What has happened does not change.
        staleTime: Number.POSITIVE_INFINITY,
        retry: tryAgain
    })
    useAskAgainOnError(older.error)
    const before = useMemo(
        () => (older.data?.pages.flatMap((page) => page.events) ?? []).filter(({ id }) => id < first),
        [older.data, first]
    )
    const more = (olderEvents && !older.data) || older.hasNextPage
    // Only the day matters here: a ticking clock does not write the whole record again.
    const today = new Date(now).setHours(12, 0, 0, 0)
    const lostAt = (list: RunEvent[]) =>
        list.find(({ type, payload }) => type === 'dispatch_result' && payload.uncertain)?.id
    // The latest are worded by themselves, so that no sentence changes as older events are opened. A send
    // that is not among them may have gone unanswered.
    const blind = olderEvents && !events.some(({ type }) => type === 'dispatch_attempt')
    const ended = !!reportedAfter(run, events)
    // "Complete" only when nothing of it is left unread.
    const stands = isOver(run.status) ? !more && 'Complete' : following && 'Following live'

    const read = () => {
        // What was read before is still kept, so a press after coming back goes on from it.
        if (older.data) void older.fetchNextPage()
        else if (wanted) void older.refetch()
        else setWanted(true)
    }

    return (
        <section aria-labelledby="record">
            <div className="record__head">
                <h2 className="h" id="record">
                    The record
                </h2>
                {stands && <span className="text-sm text-ink-soft">{stands}</span>}
            </div>
            {before.length > 0 && (
                <Rows
                    label="Earlier in the record"
                    events={before}
                    run={run}
                    today={today}
                    lost={lostAt([...before, ...events])}
                    ended={ended}
                />
            )}
            <ErrorNote error={older.error}>
                <p>So not all of the record is shown.</p>
            </ErrorNote>
            {more && (
                <p>
                    <button type="button" className="btn btn--s" disabled={older.isFetching} onClick={read}>
                        {older.isFetching ? 'Reading…' : 'Show older events'}
                    </button>
                </p>
            )}
            <Rows
                label="The latest in the record"
                events={events}
                run={run}
                today={today}
                lost={lostAt(events)}
                blind={blind}
                ended={ended}
            />
        </section>
    )
}

type RowsProps = {
    label: string
    events: RunEvent[]
    run: RunDetail
    today: number
    lost: number | undefined
    /** Events before these were not read, and may say that a send went unanswered. */
    blind?: boolean
    ended: boolean
}

const Rows = memo(function Rows({ label, events, run, today, lost, blind, ended }: RowsProps) {
    const steps = events.map((event) => {
        const after = lost !== undefined && event.id > lost

        return stepOf(event, run, today, after || (blind ? null : false), ended)
    })

    return <Trail timed label={label} steps={steps} />
})

/** The sentence with the end of an unnamed actor's id as `Who` shows it. */
function tailed(what: string, tail: string | undefined) {
    const [before, after] = tail ? what.split(` ·${tail}`) : [what]
    if (after === undefined) return what

    return (
        <>
            {before}
            <Tail tail={tail as string} />
            {after}
        </>
    )
}

function stepOf(event: RunEvent, run: RunDetail, today: number, lost: boolean | null, ended: boolean): Step {
    const [what, more] = eventText(event, run, lost, ended)
    // The request itself has the plain dot; a vote has its own mark, whatever state it leads to.
    const status = event.fromStatus === null ? undefined : known(event.toStatus)
    const stamp = status && <StatusStamp run={status} bare />

    return {
        key: String(event.id),
        name: tailed(what, tailOf(actorOf(event))),
        detail: more,
        time: (
            <time dateTime={event.createdAt} title={timeText(event.createdAt)}>
                {momentText(event.createdAt, today, today)}
            </time>
        ),
        mark: isVote(event) ? (
            <Stamp tone="pass" glyph="pass" bare>
                Approved
            </Stamp>
        ) : (
            stamp
        )
    }
}
