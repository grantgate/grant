// SPDX-License-Identifier: Apache-2.0
// What has happened to a run, oldest first (05 §7). The page's answer holds the latest events; older ones
// are read from the start of the record when asked for.

import { Button, Stamp, type Step } from '@grantgate/ui'
import { useInfiniteQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { memo, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { RunAnswer, RunDetail, RunEvent } from '../api.ts'
import { i18n, useLocale } from '../i18n.ts'
import { type PinnedOrganization, useAskAgainOnError } from '../org-gate.tsx'
import { StatusStamp } from '../status.tsx'
import { Trail } from '../trail.tsx'
import { ErrorNote } from '../ui.tsx'
import { isWaiting, tryAgain } from './release-runs.tsx'
import { isOver } from './run-outcome.ts'
import { overdue, reportedAfter } from './run-story.ts'
import { Tail, tailOf } from './run-who.tsx'
import { actorOf, eventText, isVote, known, type Seen } from './run-words.ts'
import { isWebUrl, momentText, timeText } from './shown.ts'

/** An event this much older than the newest has every one numbered before it written too. */
const SETTLED_AFTER = 60_000

/** Core's TOKEN_GRACE_MS: how long past its time limit a run's token still lives. */
const TOKEN_GRACE_MS = 60 * 60_000

/** Core's EVENTS_GRACE_MS: how long after a run ended its events are still taken. */
const EVENTS_GRACE_MS = 15 * 60_000

type RecordProps = {
    answer: RunAnswer
    organization: PinnedOrganization
    /** When the answer was read. */
    readAt: number
    /** Whether the page still reads the run. */
    following: boolean
    now: number
}

export function RunRecord({ answer, readAt, organization, following, now }: RecordProps) {
    const { t } = useTranslation('operate')
    const { run, events, olderEvents } = answer
    const { id: org, client, stopped } = organization
    const [wanted, setWanted] = useState(false)
    const first = events[0]?.id ?? 0
    const onReturn = ({ state }: { state: { error: Error | null; errorUpdatedAt: number } }) =>
        !isWaiting(state)
    // When each place was first read from, by this browser's clock: only the time since is asked of it.
    const readFrom = useRef(new Map<number, number>())
    const longOver =
        !!run.finishedAt &&
        readAt - Date.parse(run.finishedAt) > EVENTS_GRACE_MS &&
        !takesReports(run, readAt)
    const older = useInfiniteQuery({
        queryKey: ['run-events', org, run.id],
        // Two reports can be written out of the order of their numbers, so the end of a page may be short of
        // one. It is kept whole, and the next read starts before whatever was that new.
        queryFn: async ({ pageParam }) => {
            const before = readFrom.current.get(pageParam)
            const began = Date.now()
            const read = await client.runEvents(run.id, pageParam)
            // Only a read that came back counts.
            readFrom.current.set(pageParam, before ?? began)
            // By the newest time the server has told of: the browser's clock has no say.
            const newest = Math.max(...[...read.events, ...events].map((each) => Date.parse(each.createdAt)))
            // Nothing is still being written of a run long over, nor of a place first read a minute ago.
            const settled = longOver || (before !== undefined && Date.now() - before >= SETTLED_AFTER)
            let young = settled
                ? -1
                : read.events.findIndex(({ createdAt }) => newest - Date.parse(createdAt) < SETTLED_AFTER)
            // A full page that is all new is gone on from its end: there is no other way on.
            if (young === 0 && read.newerEvents) young = -1
            const last = young < 0 ? read.events.at(-1) : read.events[young - 1]

            return { events: read.events, from: last?.id ?? pageParam, unsettled: read.events[young]?.id }
        },
        initialPageParam: 0,
        // On until the latest events are reached, and again once they have left behind what was too new.
        getNextPageParam: ({ events: read, from, unsettled }) => {
            const reached = (read.at(-1)?.id ?? from) >= first

            return reached && !(unsettled !== undefined && unsettled < first) ? undefined : from
        },
        enabled: wanted && !stopped,
        // What has happened does not change.
        staleTime: Number.POSITIVE_INFINITY,
        retry: tryAgain,
        refetchOnWindowFocus: onReturn,
        refetchOnReconnect: onReturn
    })
    useAskAgainOnError(older.error)
    // Of what was read, what the latest do not show: each event once, by its number.
    const before = useMemo(() => {
        const all = older.data?.pages.flatMap((page) => page.events) ?? []
        const once = new Map(all.map((event) => [event.id, event]))

        return [...once.values()].filter(({ id }) => id < first).sort((a, b) => a.id - b.id)
    }, [older.data, first])
    const more = (olderEvents && !older.data) || older.hasNextPage
    // Only the day matters here: a ticking clock does not write the whole record again.
    const today = new Date(now).setHours(12, 0, 0, 0)
    const lostAt = (list: RunEvent[]) =>
        list.find(({ type, payload }) => type === 'dispatch_result' && payload.uncertain)?.id
    // The latest are worded by themselves, so that no sentence changes as older events are opened. A send
    // that is not among them may have gone unanswered.
    const blind = olderEvents && !events.some(({ type }) => type === 'dispatch_attempt')
    const ended = !!reportedAfter(run, events)
    // "Complete" only when nothing of it is left unread, and no report is still taken for it.
    const stands = isOver(run.status)
        ? !more && !takesReports(run, readAt) && t('runs.complete')
        : following && t('runs.followingLive')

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
                    {t('runs.record')}
                </h2>
                {stands && <span className="text-sm text-ink-soft">{stands}</span>}
            </div>
            {before.length > 0 && (
                <Rows
                    label={t('runs.earlierRecord')}
                    events={before}
                    run={run}
                    today={today}
                    lost={lostAt([...before, ...events])}
                    ended={ended}
                />
            )}
            <ErrorNote error={older.error}>
                <p>{t('runs.notAllRecord')}</p>
            </ErrorNote>
            {older.isPaused && (
                <p className="text-sm" role="status">
                    {t('runs.offlineOlder')}
                </p>
            )}
            {more && !stopped && !older.isPaused && (
                <p>
                    <Button size="s" disabled={older.isFetching} onClick={read}>
                        {older.isFetching ? t('runs.readingOlder') : t('runs.showOlder')}
                    </Button>
                </p>
            )}
            <Rows
                label={t('runs.latestRecord')}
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

/** Whether more may still be written of a run that is over (core's run-callback.ts), as of `at`. */
function takesReports(run: RunDetail, at: number) {
    const { status, result, executor, unstarted, timeoutAt, finishedAt } = run
    // Nothing reports for a checklist or a run never sent, and nothing once the run's token has died.
    if (executor === 'manual.checklist' || unstarted === 'never') return false
    if (timeoutAt && at > Date.parse(timeoutAt) + TOKEN_GRACE_MS) return false
    // For a while after the end its events are taken as before.
    if (finishedAt && at - Date.parse(finishedAt) <= EVENTS_GRACE_MS) return true
    const code = result?.error?.code

    return (
        status === 'timed_out' ||
        (status === 'dispatch_failed' && code === 'correlation_timeout') ||
        (status === 'cancelled' && code === 'cancelled_unconfirmed')
    )
}

/** Whether the run got under way so long after its send that the send itself went unheard. */
function foundLate(events: RunEvent[], event: RunEvent) {
    const sent = events.findLast(
        ({ id, type }) => id < event.id && (type === 'dispatch_attempt' || type === 'dispatch_result')
    )

    return sent?.type === 'dispatch_attempt' && overdue(sent, Date.parse(event.createdAt))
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
    const language = useLocale()
    const steps = events.flatMap((event, at) => {
        // What was said of a doubtful send stands right after it: one row tells both.
        if (saidOfSend(event) && doubtful(events[at - 1])) return []
        const next = events[at + 1]
        const said = doubtful(event) && next && saidOfSend(next) ? next : undefined
        const unread = blind ? null : false
        const after = (lost !== undefined && event.id > lost) || foundLate(events, event)
        const tried = events.some(({ id, type }) => id < event.id && type === 'dispatch_attempt')

        return stepOf(event, run, today, { lost: after || unread, tried: tried || unread, ended }, said)
    })

    return <Trail key={language} timed label={label} steps={steps} />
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

const doubtful = (event: RunEvent | undefined) =>
    event?.type === 'dispatch_result' && event.payload.uncertain === true
const saidOfSend = ({ type, payload }: RunEvent) => type === 'error' && payload.during === 'dispatch'

/** The sentence's second line, and the links a report gave with it. */
function detailOf({ payload }: RunEvent, more: ReactNode) {
    const links = (Array.isArray(payload.links) ? payload.links : []) as Array<{
        label?: unknown
        url?: unknown
    }>
    const web = links.flatMap(({ label, url }) =>
        typeof url === 'string' && isWebUrl(url)
            ? [{ url, label: typeof label === 'string' && label ? label : url }]
            : []
    )
    if (web.length === 0) return more

    return (
        <>
            {more && <span>{more}</span>}
            {web.map(({ url, label }, at) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: what a past report gave does not change
                <span key={at}>
                    <a href={url} target="_blank" rel="noopener noreferrer" className="underline">
                        {label}
                    </a>
                </span>
            ))}
        </>
    )
}

function stepOf(event: RunEvent, run: RunDetail, today: number, seen: Seen, said?: RunEvent): Step {
    const [what, own] = eventText(event, run, seen)
    const more = said ? eventText(said, run)[1] : own
    // The request itself has the plain dot; a vote has its own mark, whatever state it leads to.
    const status = event.fromStatus === null ? undefined : known(event.toStatus)
    const stamp = status && <StatusStamp run={status} bare />

    return {
        key: String(event.id),
        name: tailed(what, tailOf(actorOf(event))),
        detail: detailOf(event, more),
        time: (
            <time dateTime={event.createdAt} title={timeText(event.createdAt)}>
                {momentText(event.createdAt, today, today)}
            </time>
        ),
        mark: isVote(event) ? (
            <Stamp tone="pass" glyph="pass" bare>
                {i18n.getFixedT(null, 'operate')('runs.approved')}
            </Stamp>
        ) : (
            stamp
        )
    }
}
