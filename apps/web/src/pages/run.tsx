// SPDX-License-Identifier: Apache-2.0
// One run (05 §7), at the address Grant gives to CI: how far it has come, what it was given and where it
// runs. It is read again while the run is under way, and left alone once it is over.

import type { ExecutorKind } from '@grantgate/config-model'
import { ArrowIcon, Note, OutIcon, ShieldIcon, Trail } from '@grantgate/ui'
import { useQuery } from '@tanstack/react-query'
import { Link, Navigate, useParams } from '@tanstack/react-router'
import { type ReactNode, useRef, useState } from 'react'
import { isRefused, type RunAnswer, type RunDetail, type RunEvent } from '../api.ts'
import { OrgGate, type PinnedOrganization, useAskAgainOnError } from '../org-gate.tsx'
import { StatusStamp } from '../status.tsx'
import { ErrorNote } from '../ui.tsx'
import { placesOf } from './release-ran.ts'
import { isWaiting, pagedEvery, pollEvery, tryAgain, useNow } from './release-runs.tsx'
import { ProjectNotes, Waiting } from './releases.tsx'
import { Cancel, Decide, useCanCancel, withdraws } from './run-actions.tsx'
import { isOver } from './run-outcome.ts'
import { RunRecord } from './run-record.tsx'
import { providerOf, reportedAfter, type Station, sending, stationsOf, unanswered } from './run-story.ts'
import { Named } from './run-who.tsx'
import { Work } from './run-work.tsx'
import { durationText, isWebUrl, momentText, timeText } from './shown.ts'

/** As the address allows it: a word there is another route of the API, which answers with something else. */
const NUMBER = /^[1-9]\d{0,9}$/

/** A run that says nothing for this long is pointed out (05 §7). */
const QUIET_AFTER = 15 * 60_000

export function Run() {
    const { project, number } = useParams({ from: '/projects/$project/runs/$number' })

    return (
        <OrgGate title={NUMBER.test(number) ? `Run #${number}` : 'Run'} wide ownHeading>
            {(_me, organization) => (
                <RunPage
                    key={`${project}/${number}`}
                    project={project}
                    number={number}
                    organization={organization}
                />
            )}
        </OrgGate>
    )
}

type PageProps = { project: string; number: string; organization: PinnedOrganization }

function RunPage({ project, number, organization }: PageProps) {
    const { id: org, client, stopped } = organization
    // Only for the colour of the place: the page stands without it.
    const config = useQuery({
        queryKey: ['config', org, project],
        queryFn: () => client.config(project),
        enabled: !stopped
    })
    const onReturn = ({ state }: { state: { error: Error | null; errorUpdatedAt: number } }) =>
        !isWaiting(state)
    const read = useQuery({
        queryKey: ['run', org, project, number],
        queryFn: () => client.run(project, number),
        enabled: !stopped && NUMBER.test(number),
        retry: tryAgain,
        refetchOnWindowFocus: onReturn,
        refetchOnReconnect: onReturn,
        refetchInterval: ({ state }) =>
            pagedEvery({ error: state.error }, pollEvery(state.data ? [state.data.run] : []))
    })
    useAskAgainOnError(read.error)
    const now = useNow(read.data?.run.status === 'running' ? 1000 : undefined)
    const slug = read.data?.run.project.slug

    // The URL may hold the project's id: the page is at the project's slug, as its menu is.
    if (slug !== undefined && slug !== project) {
        return <Navigate to="/projects/$project/runs/$number" params={{ project: slug, number }} replace />
    }

    return (
        <>
            {!read.data && <h1 className="title">{NUMBER.test(number) ? `Run #${number}` : 'Run'}</h1>}
            <ProjectNotes project={project} organization={organization} saysAccess={false} />
            {!NUMBER.test(number) && (
                <p role="alert">
                    There is no such run.{' '}
                    <Link to="/projects/$project/runs" params={{ project }} className="underline">
                        See the runs of the project
                    </Link>
                </p>
            )}
            {read.isLoading && <Waiting label="Loading the run…" />}
            {read.isPending && read.isPaused && (
                <p className="text-sm" role="status">
                    This browser is offline. The run is read once it is back online.
                </p>
            )}
            <ErrorNote error={read.error}>
                {read.isRefetchError && <p>So this page may be out of date.</p>}
            </ErrorNote>
            {read.error && !isRefused(read.error) && (
                <p>
                    <button type="button" className="btn btn--s" onClick={() => void read.refetch()}>
                        Read again
                    </button>
                </p>
            )}
            {read.data && (
                <Shown
                    project={project}
                    answer={read.data}
                    readAt={read.dataUpdatedAt}
                    organization={organization}
                    following={!stopped && !read.error && read.fetchStatus !== 'paused'}
                    color={
                        placesOf(config.data).find(({ id }) => id === read.data.run.environment?.id)?.color
                    }
                    now={now}
                />
            )}
        </>
    )
}

type ShownProps = {
    project: string
    answer: RunAnswer
    readAt: number
    organization: PinnedOrganization
    /** Whether the page still reads the run. */
    following: boolean
    color: string | undefined
    now: number
}

function Shown({ project, answer, readAt, organization, following, color, now }: ShownProps) {
    const { run, events } = answer
    const link = run.external?.url && isWebUrl(run.external.url) ? run.external.url : undefined
    const provider = providerOf(run.executor)
    const environment = run.environment
    const reported = reportedAfter(run, events)
    const clock = clockOf(run, now, !!reported)
    const { can: canCancel, roles } = useCanCancel(run, project, organization)
    const [cancelling, setCancelling] = useState(false)
    const cancelButton = useRef<HTMLButtonElement>(null)
    const keep = () => {
        setCancelling(false)
        cancelButton.current?.focus()
    }
    const sent = unanswered(events, readAt)

    return (
        <>
            <section className="runhead field" data-place={color}>
                <div className="runhead__in">
                    <div className="runhead__what">
                        <p className="runhead__state">
                            <span className="plate">
                                <StatusStamp run={run.status} />
                            </span>
                            <span>Run #{run.number}</span>
                        </p>
                        <h1 className="title">{run.action.label}</h1>
                        <p className="runhead__to">
                            {run.release.tag === null ? (
                                <span>Release not kept</span>
                            ) : (
                                <Link
                                    to="/projects/$project/releases/$releaseId"
                                    params={{ project, releaseId: run.release.id }}
                                    className="underline"
                                >
                                    {run.release.tag}
                                </Link>
                            )}
                            {environment && (
                                <>
                                    <ArrowIcon />
                                    <span className="sr">to </span>
                                    <span>{environment.name}</span>
                                    {environment.protected && (
                                        <>
                                            <ShieldIcon />
                                            <span className="sr">, protected</span>
                                        </>
                                    )}
                                </>
                            )}
                        </p>
                    </div>
                    <div className="runhead__side">
                        {clock && (
                            <p className="runhead__clock">
                                {clock.big}
                                {clock.small && <small>{clock.small}</small>}
                            </p>
                        )}
                        <div className="runhead__do">
                            {link && (
                                <a href={link} target="_blank" rel="noopener noreferrer" className="btn">
                                    Open {provider === 'GitHub' ? 'in GitHub' : 'at the provider'}
                                    <OutIcon />
                                </a>
                            )}
                            {canCancel && (
                                <button
                                    ref={cancelButton}
                                    type="button"
                                    className="btn"
                                    aria-expanded={cancelling}
                                    onClick={() => setCancelling(!cancelling)}
                                >
                                    {withdraws(run, organization.viewer)
                                        ? 'Withdraw request…'
                                        : 'Cancel run…'}
                                </button>
                            )}
                            {/* The release's own form asks and decides: nothing is sent from here. */}
                            {isOver(run.status) && run.release.tag !== null && (
                                <Link
                                    to="/projects/$project/releases/$releaseId"
                                    params={{ project, releaseId: run.release.id }}
                                    search={{ action: run.action.id, environment: environment?.id }}
                                    className="btn"
                                >
                                    Run again
                                </Link>
                            )}
                        </div>
                    </div>
                    <div className="runhead__line">
                        <Trail
                            across
                            label="How far this run is"
                            steps={stepsOf(stationsOf(run, sent, !!reported, now), now)}
                        />
                    </div>
                </div>
            </section>
            <Cancel
                run={run}
                organization={organization}
                asked={cancelling}
                open={cancelling && canCancel}
                onClose={keep}
                roles={roles}
                inFlight={sending(events, readAt)}
            />
            <Decide run={run} organization={organization} />
            <Work run={run} organization={organization} readAt={readAt} />
            <RunNotes run={run} events={events} readAt={readAt} link={link} sent={sent} reported={reported} />
            <div className="cols">
                <RunRecord
                    answer={answer}
                    readAt={readAt}
                    organization={organization}
                    following={following}
                    now={now}
                />
                <div className="cols__rail">
                    <Given run={run} />
                    <Runs run={run} link={link} reported={!!reported} />
                </div>
            </div>
        </>
    )
}

function Moment({ at, text }: { at: string; text: string }) {
    return (
        <time dateTime={at} title={timeText(at)}>
            {text}
        </time>
    )
}

/** A day's name after other words: `since yesterday, 10:51`. */
const within = (when: string) => when.replace(/^(Today|Yesterday)/, (day) => day.toLowerCase())

function stepsOf(stations: Station[], now: number) {
    // A moment says its day when it is not that of the one before it, the first when it is not today's.
    let before: string | number = now

    return stations.map(({ key, name, state, at, said, who, more }) => {
        const when = at && momentText(at, before, now)
        before = at ?? before

        return {
            key,
            name,
            state,
            detail: (at || said || who || more) && (
                <>
                    {(at || said) && (
                        <span>
                            {said && at ? `${said} ` : said}
                            {at && when && <Moment at={at} text={said ? within(when) : when} />}
                        </span>
                    )}
                    {(who || more) && (
                        <span>
                            {who && <Named who={who} />}
                            {who && more && ', '}
                            {more}
                        </span>
                    )}
                </>
            )
        }
    })
}

/** The large figure of the head: how long, what is still needed, or that it never went. */
function clockOf(
    run: RunDetail,
    now: number,
    reported: boolean
): { big: string; small?: ReactNode } | undefined {
    const { startedAt, finishedAt, status, approval } = run
    // `at 10:51:07` today; another day is named in its place.
    const at = (value: string) => {
        const text = momentText(value, now, now)

        return (
            <>
                {text.includes(',') ? '' : 'at '}
                <Moment at={value} text={within(text)} />
            </>
        )
    }

    if (startedAt) {
        if (run.resultMode === 'fire_and_forget') return { big: 'Sent', small: 'Grant does not follow it' }
        const from = Date.parse(startedAt)
        if (finishedAt)
            return {
                big: durationText(Date.parse(finishedAt) - from),
                small: <>finished {at(finishedAt)}</>
            }

        return isOver(status) ? undefined : { big: durationText(Math.max(1000, now - from)) }
    }
    if (status === 'awaiting_approval' && approval) {
        const needed = Math.max(0, approval.required - (approval.counting ?? run.approvals.recorded))
        const word = needed === 1 ? 'approval' : 'approvals'

        return { big: `${needed} of ${approval.required}`, small: `${word} still needed` }
    }
    if (!finishedAt || reported) return undefined
    if (run.unstarted === 'never')
        return {
            big: run.executor === 'manual.checklist' ? 'Not started' : 'Not sent',
            small: at(finishedAt)
        }

    return { big: 'Not known', small: 'whether it started' }
}

const mayStillRun = ({ status, unstarted, result }: RunDetail, reported: boolean) =>
    status === 'cancelled' &&
    !reported &&
    (unstarted === 'not_known' || result?.error?.code === 'cancelled_unconfirmed')

/** Whether a notice prints the run's note: where none does, the facts do. */
const noteNoticed = (run: RunDetail, reported: boolean) =>
    !run.result?.error?.message &&
    (['dispatch_failed', 'failed', 'timed_out'].includes(run.status) || mayStillRun(run, reported))

type NotesProps = {
    run: RunDetail
    events: RunEvent[]
    readAt: number
    link: string | undefined
    sent: ReturnType<typeof unanswered>
    reported: ReturnType<typeof reportedAfter>
}

/** What a person should know before doing anything about this run. */
function RunNotes({ run, events, readAt, link, sent, reported }: NotesProps) {
    const { status, action, result, environment } = run
    const provider = providerOf(run.executor)
    const Provider = provider === 'GitHub' ? provider : 'The provider'
    const byHand = run.resultMode === 'manual'
    const where = environment ? ` on ${environment.name}` : ''
    const error = result?.error
    const said = error?.message ?? result?.note
    const words = (
        <>
            {said && <p className="said">{said}</p>}
            {error?.hint && <p>{error.hint}</p>}
        </>
    )
    // Where the server says what to do, the page does not say it a second time.
    const advice = (text: string) => !error?.hint && <p>{text}</p>
    const plain = !error?.message && !error?.hint
    // What Grant wrote of its own trouble is not a word from the run.
    const heard = events.findLast(({ type }) => type !== 'error' && type !== 'card_updated')
    const lastWord = heard?.createdAt ?? run.startedAt
    // Up to the last read: a page that cannot read has not heard that the run is silent.
    const silent = lastWord ? readAt - Date.parse(lastWord) : 0
    const waiting = run.dispatchUncertain && !isOver(status) ? sent : undefined

    return (
        <>
            {status === 'dispatch_failed' &&
                (run.unstarted === 'never' ? (
                    <Note tone="error" title={`${action.label} did not start`}>
                        {words}
                        <p>Nothing ran{where}.</p>
                    </Note>
                ) : (
                    <Note tone="error" title={`Grant cannot say whether ${action.label} started`}>
                        {words}
                        {advice(`It may be running. Check at ${provider} before running it again.`)}
                    </Note>
                ))}
            {status === 'failed' && (
                <Note
                    tone="error"
                    title={`${action.label} failed${where}`}
                    actions={
                        plain &&
                        link && (
                            <Out href={link}>
                                Open {provider === 'GitHub' ? 'in GitHub' : 'at the provider'}
                            </Out>
                        )
                    }
                >
                    {words}
                    {plain && (
                        <p>
                            {byHand
                                ? 'It was marked as failed by hand. Check what was done'
                                : `See what went wrong at ${provider}`}{' '}
                            before running the action again.
                        </p>
                    )}
                </Note>
            )}
            {reported && (
                <Note tone="care" title={`The run reported afterwards that ${reported.said}`}>
                    {reported.note && <p className="said">{reported.note}</p>}
                    <p>It stays cancelled in Grant.</p>
                </Note>
            )}
            {mayStillRun(run, !!reported) && (
                <Note tone="care" title="It may still be running">
                    {words}
                    {advice(
                        `Grant cancelled it on its side only. Check at ${provider} before running it again.`
                    )}
                </Note>
            )}
            {status === 'timed_out' && (
                <Note tone="care" title="Grant stopped waiting for a result">
                    {words}
                    {advice(
                        byHand
                            ? 'Check whether the work was done before running the action again.'
                            : `It may still be running at ${provider}. Check there before running it again.`
                    )}
                </Note>
            )}
            {status === 'running' && !byHand && silent >= QUIET_AFTER && (
                <Note tone="care" title={`No updates for ${durationText(silent)}`}>
                    <p>The run may still be going. Check at {provider}.</p>
                </Note>
            )}
            {waiting === 'silent' && (
                <Note tone="care" title="It was sent and no answer came back">
                    <p>{Provider} may be running it.</p>
                </Note>
            )}
            {waiting === 'unclear' && (
                <Note tone="care" title="Grant cannot tell whether it started">
                    <p>{Provider} may be running it.</p>
                </Note>
            )}
            {waiting === 'accepted' && (
                <Note tone="care" title="Sent, and Grant is looking for the run">
                    <p>{Provider} accepted it without saying which run it started.</p>
                </Note>
            )}
            {run.releaseChanged && status === 'awaiting_approval' && (
                <Note tone="care" title="The release was built again after this was asked">
                    <p>It can no longer be approved. Ask again from the release.</p>
                </Note>
            )}
        </>
    )
}

type Value = NonNullable<RunDetail['inputs']>[number]['value']

const valueText = (value: Value): string => {
    if (Array.isArray(value)) return value.map(valueText).join(', ') || 'None'
    if (typeof value === 'boolean') return value ? 'Yes' : 'No'

    return value === null || value === '' ? 'None' : String(value)
}

/** The inputs as they were given. The server leaves a secret one out. */
function Given({ run }: { run: RunDetail }) {
    return (
        <section aria-labelledby="given">
            <h2 className="h" id="given">
                What it was given
            </h2>
            {run.inputs === null && (
                <p className="text-ink-soft">
                    Grant cannot show the inputs: the settings this run was asked with cannot be read.
                </p>
            )}
            <dl className="facts">
                {run.inputs?.map(({ key, label, value }) => (
                    <div key={key}>
                        <dt>{label}</dt>
                        <dd>{valueText(value)}</dd>
                    </div>
                ))}
                <div>
                    <dt>Reason</dt>
                    <dd>{run.reason ?? <span className="text-ink-soft">None given</span>}</dd>
                </div>
            </dl>
        </section>
    )
}

const EXECUTORS: Partial<Record<ExecutorKind, string>> = {
    'github.workflow_dispatch': 'A GitHub workflow',
    'http.request': 'An HTTP request',
    'manual.checklist': 'A checklist, done by hand'
}

function Out({ href, children }: { href: string; children: ReactNode }) {
    return (
        <a href={href} target="_blank" rel="noopener noreferrer" className="facts__link">
            {children}
            <OutIcon />
        </a>
    )
}

function Runs({ run, link, reported }: { run: RunDetail; link: string | undefined; reported: boolean }) {
    const { executor, external, result, release } = run
    // The provider's own word only: `conclusion` is Grant's, and says what the stamp says.
    const providerStatus = result?.providerStatus
    // Once for each address.
    const links = new Map(
        (result?.links ?? []).flatMap(({ label, url }) =>
            url && url !== link && isWebUrl(url) ? [[url, label || url] as const] : []
        )
    )
    // A connector with no id of the provider's own keeps the run's, which names nothing there.
    const theirs = external?.id === run.id ? undefined : external?.id
    const name = theirs ? `Run ${theirs}` : 'The run there'

    return (
        <section aria-labelledby="runs">
            <h2 className="h" id="runs">
                Where it runs
            </h2>
            <dl className="facts">
                <div>
                    <dt>Executor</dt>
                    <dd>{executor ? (EXECUTORS[executor] ?? executor) : 'Not known'}</dd>
                </div>
                {(release.commitSha || run.releaseChanged) && (
                    <div>
                        <dt>Commit</dt>
                        <dd>
                            {/* The release is read as it is now: a later build's commit is not this run's. */}
                            {run.releaseChanged ? (
                                'Built again since'
                            ) : (
                                <code title={release.commitSha ?? ''}>{release.commitSha?.slice(0, 7)}</code>
                            )}
                        </dd>
                    </div>
                )}
                {providerStatus && (
                    <div>
                        <dt>Provider said</dt>
                        <dd>{providerStatus}</dd>
                    </div>
                )}
                {result?.note && !noteNoticed(run, reported) && (
                    <div>
                        <dt>Note</dt>
                        <dd>{result.note}</dd>
                    </div>
                )}
                {(link || theirs || links.size > 0) && (
                    <div>
                        <dt>Links</dt>
                        <dd>
                            {link ? <Out href={link}>{name}</Out> : theirs && <span>{name}</span>}
                            {[...links].map(([url, label]) => (
                                <Out key={url} href={url}>
                                    {label}
                                </Out>
                            ))}
                        </dd>
                    </div>
                )}
            </dl>
        </section>
    )
}
